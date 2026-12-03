import crypto from 'node:crypto';
import request from 'supertest';
import { createApp } from '../../src/app.js';
import { prisma } from '../../src/utils/prisma.js';
import { createStreamToken, verifyStreamToken } from '../../src/services/telephony/streamToken.service.js';
import { plivoService } from '../../src/services/telephony/plivo.service.js';
import { isWithinCallingWindow, releaseStaleDialingEnrollments } from '../../src/services/campaignWorker.service.js';
import { CallerIdError, resolveOutboundCallerId } from '../../src/services/telephony/callerId.service.js';

const app = createApp();

describe('Voice call safety', () => {
  describe('stream tokens', () => {
    it('accepts a fresh token for the same session only', () => {
      const token = createStreamToken('session-a');
      expect(verifyStreamToken('session-a', token)).toBe(true);
      expect(verifyStreamToken('session-b', token)).toBe(false);
    });

    it('rejects missing, tampered and expired tokens', () => {
      const token = createStreamToken('session-a', 60);
      expect(verifyStreamToken('session-a', undefined)).toBe(false);
      expect(verifyStreamToken('session-a', `${token}x`)).toBe(false);
      const [exp, sig] = token.split('.');
      expect(verifyStreamToken('session-a', `${Number(exp) + 1000}.${sig}`)).toBe(false);
      expect(verifyStreamToken('session-a', token, Date.now() + 61_000)).toBe(false);
    });
  });

  describe('calling window', () => {
    it('fails closed on an invalid time zone', () => {
      expect(isWithinCallingWindow('00:00', '23:59', 'Not/AZone')).toBe(false);
    });

    it('allows a window covering the whole day and refuses an empty one', () => {
      expect(isWithinCallingWindow('00:00', '23:59', 'Asia/Kolkata')).toBe(true);
      expect(isWithinCallingWindow('23:59', '00:00', 'Asia/Kolkata')).toBe(false);
    });
  });

  describe('Plivo webhook signatures', () => {
    const original = process.env['PLIVO_AUTH_TOKEN'];
    afterEach(() => {
      if (original === undefined) delete process.env['PLIVO_AUTH_TOKEN'];
      else process.env['PLIVO_AUTH_TOKEN'] = original;
    });

    const sign = (token: string, url: string, nonce: string) =>
      crypto.createHmac('sha256', token).update(`${url}${nonce}`).digest('base64');

    it('fails closed when no auth token is configured', () => {
      delete process.env['PLIVO_AUTH_TOKEN'];
      expect(plivoService.verifyWebhookSignature('https://x/y', 'n', 'sig')).toBe(false);
    });

    it('verifies a correct signature, with or without the query string, and rejects a wrong one', () => {
      process.env['PLIVO_AUTH_TOKEN'] = 'test-plivo-token';
      const url = 'https://api.example.com/api/webhooks/plivo/answer/abc?x=1';
      expect(plivoService.verifyWebhookSignature(url, 'nonce1', sign('test-plivo-token', url, 'nonce1'))).toBe(true);
      const bare = 'https://api.example.com/api/webhooks/plivo/answer/abc';
      expect(plivoService.verifyWebhookSignature(url, 'nonce1', sign('test-plivo-token', bare, 'nonce1'))).toBe(true);
      expect(plivoService.verifyWebhookSignature(url, 'nonce1', sign('wrong-token', url, 'nonce1'))).toBe(false);
    });

    it('rejects an unsigned inbound call webhook when a token is configured', async () => {
      process.env['PLIVO_AUTH_TOKEN'] = 'test-plivo-token';
      const res = await request(app)
        .post('/api/webhooks/plivo/inbound')
        .send({ From: '+919800000001', To: '+918000000001', CallUUID: `sig-test-${Date.now()}` });
      expect(res.status).toBe(403);
    });

    it('no longer exposes the public debug endpoint', async () => {
      delete process.env['PLIVO_AUTH_TOKEN'];
      const res = await request(app).get('/api/webhooks/plivo/debug-last');
      expect(res.status).toBe(404);
    });
  });

  describe('outbound caller ID', () => {
    const originalFrom = process.env['PLIVO_FROM_NUMBER'];
    let orgId: string;
    let otherOrgId: string;

    beforeAll(async () => {
      orgId = (await prisma.organization.create({ data: { name: 'CallerId Org' } })).id;
      otherOrgId = (await prisma.organization.create({ data: { name: 'CallerId Other Org' } })).id;
      await prisma.plivoNumber.create({
        data: { organizationId: otherOrgId, phoneNumber: `+9180${Date.now().toString().slice(-8)}`, isActive: true },
      });
    });

    afterAll(async () => {
      await prisma.plivoNumber.deleteMany({ where: { organizationId: { in: [orgId, otherOrgId] } } });
      await prisma.organization.deleteMany({ where: { id: { in: [orgId, otherOrgId] } } });
      if (originalFrom === undefined) delete process.env['PLIVO_FROM_NUMBER'];
      else process.env['PLIVO_FROM_NUMBER'] = originalFrom;
    });

    it('refuses to call when the workspace has no number and no platform number is set', async () => {
      delete process.env['PLIVO_FROM_NUMBER'];
      await expect(resolveOutboundCallerId(orgId)).rejects.toBeInstanceOf(CallerIdError);
    });

    it("refuses another workspace's number as caller ID", async () => {
      const foreign = await prisma.plivoNumber.findFirstOrThrow({ where: { organizationId: otherOrgId } });
      await expect(resolveOutboundCallerId(orgId, foreign.phoneNumber)).rejects.toMatchObject({
        code: 'CALLER_ID_NOT_OWNED',
      });
    });

    it("uses the workspace's own active number", async () => {
      const own = `+9181${Date.now().toString().slice(-8)}`;
      await prisma.plivoNumber.create({ data: { organizationId: orgId, phoneNumber: own, isActive: true, isPrimary: true } });
      await expect(resolveOutboundCallerId(orgId)).resolves.toBe(own);
      await expect(resolveOutboundCallerId(orgId, own)).resolves.toBe(own);
    });
  });

  describe('stuck campaign calls', () => {
    let orgId: string;

    beforeAll(async () => {
      orgId = (await prisma.organization.create({ data: { name: 'Stale Dialing Org' } })).id;
    });

    afterAll(async () => {
      await prisma.campaignEnrollment.deleteMany({ where: { organizationId: orgId } });
      await prisma.campaign.deleteMany({ where: { organizationId: orgId } });
      await prisma.lead.deleteMany({ where: { organizationId: orgId } });
      await prisma.organization.delete({ where: { id: orgId } });
    });

    it('releases enrollments stuck in DIALING and leaves fresh ones alone', async () => {
      const campaign = await prisma.campaign.create({ data: { organizationId: orgId, name: 'Stale test' } });
      const mk = async (phone: string, attempts: number, lockedAt: Date) => {
        const lead = await prisma.lead.create({ data: { organizationId: orgId, fullName: `Lead ${phone}`, phone } });
        return prisma.campaignEnrollment.create({
          data: { campaignId: campaign.id, organizationId: orgId, leadId: lead.id, phone, status: 'DIALING', attempts, maxAttempts: 3, lockedAt },
        });
      };
      const hourAgo = new Date(Date.now() - 60 * 60 * 1000);
      const retry = await mk('+919811100001', 1, hourAgo);
      const exhausted = await mk('+919811100002', 3, hourAgo);
      const fresh = await mk('+919811100003', 1, new Date());

      await releaseStaleDialingEnrollments();

      const byId = async (id: string) => (await prisma.campaignEnrollment.findUniqueOrThrow({ where: { id } })).status;
      expect(await byId(retry.id)).toBe('RETRY_SCHEDULED');
      expect(await byId(exhausted.id)).toBe('FAILED');
      expect(await byId(fresh.id)).toBe('DIALING');
    });
  });
});
