import { describe, expect, it, vi } from 'vitest';
import { matchesEditorialRealImageBinding } from '@postmill-ai/nestjs-libraries/database/prisma/posts/editorial-real-image-scope';
import { EDITORIAL_TEST_MAX_TARGET, editorialReleaseConfig } from './editorial-session-runtime';
import { editorialMachineConfig, editorialMachineRoutesEnabled } from './editorial-machine-runtime';

const valid = Object.freeze({
  EDITORIAL_TEST_MACHINE_ENABLED: 'true',
  EDITORIAL_TEST_MAX_TARGET: EDITORIAL_TEST_MAX_TARGET,
  EDITORIAL_TEST_ORG_ID: 'org-test-01',
  EDITORIAL_TEST_INTEGRATION_ID: 'integration-01',
  EDITORIAL_TEST_CAMPAIGN_ID: 'campaign-01',
  EDITORIAL_TEST_CHANNEL_ID: '4',
  EDITORIAL_TEST_PROFILE_REF: 'life-stories-terra-test@v1',
  EDITORIAL_TEST_IMAGE_MODE: 'disabled',
  EDITORIAL_TEST_MACHINE_TOKEN_SHA256: 'a'.repeat(64),
  EDITORIAL_TEST_MACHINE_EXPIRES_AT: '2099-01-01T00:00:00.000Z',
});

describe('Editorial 13 — machine ingress default-off test-channel gate', () => {
  it('rejects absent or partial configuration, wrong target and paid image modes', () => {
    const invalid = [
      {},
      { ...valid, EDITORIAL_TEST_MACHINE_ENABLED: 'false' },
      { ...valid, EDITORIAL_TEST_MACHINE_ENABLED: 'TRUE' },
      { ...valid, EDITORIAL_TEST_MACHINE_ENABLED: undefined },
      { ...valid, EDITORIAL_TEST_ORG_ID: '' },
      { ...valid, EDITORIAL_TEST_ORG_ID: 'org;DROP TABLE' },
      { ...valid, EDITORIAL_TEST_INTEGRATION_ID: '' },
      { ...valid, EDITORIAL_TEST_INTEGRATION_ID: 'fixture:fake' },
      { ...valid, EDITORIAL_TEST_CAMPAIGN_ID: undefined },
      { ...valid, EDITORIAL_TEST_CHANNEL_ID: '0' },
      { ...valid, EDITORIAL_TEST_CHANNEL_ID: '9223372036854775808' },
      { ...valid, EDITORIAL_TEST_PROFILE_REF: 'invalid' },
      { ...valid, EDITORIAL_TEST_IMAGE_MODE: 'automatic' },
      { ...valid, EDITORIAL_TEST_IMAGE_MODE: 'manual' },
      { ...valid, EDITORIAL_TEST_MAX_TARGET: 'max:-123' },
      { ...valid, EDITORIAL_TEST_MAX_TARGET: 'My chanel2' },
      { ...valid, EDITORIAL_TEST_MACHINE_TOKEN_SHA256: '' },
      { ...valid, EDITORIAL_TEST_MACHINE_TOKEN_SHA256: 'A'.repeat(64) },
      { ...valid, EDITORIAL_TEST_MACHINE_EXPIRES_AT: '2025-01-01T00:00:00.000Z' },
      { ...valid, EDITORIAL_TEST_MACHINE_EXPIRES_AT: '2099-01-01' },
      { ...valid, EDITORIAL_TEST_MACHINE_EXPIRES_AT: '2099-02-30T00:00:00.000Z' },
    ];
    for (const env of invalid) {
      expect(editorialMachineConfig(env, Date.UTC(2026, 10, 22))).toBeNull();
      expect(editorialMachineRoutesEnabled(env)).toBe(false);
    }
  });

  it('opens only the configured channel-4 after-text machine scope', () => {
    const real = { ...valid, EDITORIAL_TEST_IMAGE_MODE: 'after_text_approval',
      EDITORIAL_TEST_REAL_IMAGE_ENABLED: 'true', EDITORIAL_TEST_SESSION_ENABLED: 'true' };
    const now = Date.UTC(2026, 11, 12);
    expect(editorialMachineConfig(real, now)?.credential).toMatchObject({
      org_id: valid.EDITORIAL_TEST_ORG_ID, integration_id: valid.EDITORIAL_TEST_INTEGRATION_ID,
      campaign_id: valid.EDITORIAL_TEST_CAMPAIGN_ID, profile_ref: valid.EDITORIAL_TEST_PROFILE_REF,
      channel_id: '4', image_mode: 'after_text_approval', is_test: true,
    });
    for (const drift of [
      { EDITORIAL_TEST_REAL_IMAGE_ENABLED: 'false' }, { EDITORIAL_TEST_SESSION_ENABLED: 'false' },
      { EDITORIAL_TEST_CHANNEL_ID: '5' }, { EDITORIAL_TEST_INTEGRATION_ID: 'mock-review-fake' },
      { EDITORIAL_TEST_MAX_TARGET: 'max:1' }, { EDITORIAL_TEST_IMAGE_MODE: 'automatic' },
    ]) expect(editorialMachineConfig({ ...real, ...drift }, now)).toBeNull();
    expect(editorialMachineConfig(valid, now)?.credential).toMatchObject({ image_mode: 'disabled' });
  });

  it('denies the pre-image scope when disabled or when any exact binding field drifts', () => {
    const real = { ...valid, EDITORIAL_TEST_IMAGE_MODE: 'after_text_approval',
      EDITORIAL_TEST_REAL_IMAGE_ENABLED: 'true', EDITORIAL_TEST_SESSION_ENABLED: 'true' };
    const scope = editorialMachineConfig(real)?.credential;
    expect(scope).toBeDefined();
    for (const [key, value] of Object.entries(real)) vi.stubEnv(key, value);
    try {
      expect(matchesEditorialRealImageBinding(scope)).toBe(true);
      for (const [key, value] of Object.entries({
        org_id: 'wrong', integration_id: 'wrong', campaign_id: 'wrong',
        profile_ref: 'wrong@v1', channel_id: '5', image_mode: 'automatic', is_test: false,
      })) expect(matchesEditorialRealImageBinding({ ...scope, [key]: value })).toBe(false);
      vi.stubEnv('EDITORIAL_TEST_REAL_IMAGE_ENABLED', 'false');
      expect(matchesEditorialRealImageBinding(scope)).toBe(false);
    } finally { vi.unstubAllEnvs(); }
  });

  it('binds only the exact test org, integration, campaign and channel', () => {
    expect(editorialMachineConfig(valid, Date.UTC(2026, 10, 22))).toEqual({
      targetInternalId: EDITORIAL_TEST_MAX_TARGET,
      credential: {
        org_id: 'org-test-01',
        integration_id: 'integration-01',
        campaign_id: 'campaign-01',
        channel_id: '4',
        profile_ref: 'life-stories-terra-test@v1',
        is_test: true,
        image_mode: 'disabled',
        token_sha256: 'a'.repeat(64),
        expires_at: '2099-01-01T00:00:00.000Z',
      },
    });
    expect(editorialMachineRoutesEnabled(valid)).toBe(true);
  });

  it('keeps human review and publication independently disabled', () => {
    expect(editorialReleaseConfig(valid)).toBeNull();
    expect(editorialReleaseConfig({ ...valid, EDITORIAL_TEST_RELEASE_ENABLED: 'true' })).toBeNull();
    expect(editorialMachineConfig(valid, Date.UTC(2099, 0, 1))).toBeNull();
  });
});
