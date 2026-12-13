import type { EditorialScope } from './editorial-ingress';

export const EDITORIAL_IMAGE_TEST_TARGET = 'max:-73052031470103';
const ID = /^[A-Za-z0-9_.:-]{1,200}$/;
const PROFILE = /^[a-z][a-z0-9_-]{0,63}@v[1-9][0-9]{0,8}$/;

// One deployment-owned scope, independently checked against the owner-owned
// native binding and the immutable receipt at every live image transition.
export function editorialRealImageScope(
  env: Readonly<Record<string, string | undefined>> = process.env,
): EditorialScope | null {
  const org = env.EDITORIAL_TEST_ORG_ID;
  const integration = env.EDITORIAL_TEST_INTEGRATION_ID;
  const campaign = env.EDITORIAL_TEST_CAMPAIGN_ID;
  const profile = env.EDITORIAL_TEST_PROFILE_REF;
  if (env.EDITORIAL_TEST_REAL_IMAGE_ENABLED !== 'true' ||
      env.EDITORIAL_TEST_SESSION_ENABLED !== 'true' ||
      env.EDITORIAL_TEST_MAX_TARGET !== EDITORIAL_IMAGE_TEST_TARGET ||
      env.EDITORIAL_TEST_CHANNEL_ID !== '4' ||
      env.EDITORIAL_TEST_IMAGE_MODE !== 'after_text_approval' ||
      !org || !ID.test(org) || !integration || !ID.test(integration) ||
      integration.startsWith('fixture:') || integration.startsWith('mock-review-') ||
      !campaign || !ID.test(campaign) || !profile || !PROFILE.test(profile)) return null;
  return { org_id: org, integration_id: integration, campaign_id: campaign,
    profile_ref: profile, channel_id: '4', image_mode: 'after_text_approval', is_test: true };
}

// The fixed signed wire binding omits campaign and sometimes channel/mode.
// Full native scope is also checked by the repository before signing.
export function matchesEditorialRealImageBinding(
  value: unknown, channel?: string, imageMode?: unknown,
): boolean {
  const real = editorialRealImageScope();
  if (!real || !value || typeof value !== 'object') return false;
  const binding = value as Record<string, unknown>;
  return binding.org_id === real.org_id && binding.integration_id === real.integration_id &&
    binding.profile_ref === real.profile_ref && binding.is_test === true &&
    (!('campaign_id' in binding) || binding.campaign_id === real.campaign_id) &&
    (channel === undefined || channel === real.channel_id) &&
    (!('channel_id' in binding) || binding.channel_id === real.channel_id) &&
    (imageMode === undefined || imageMode === real.image_mode) &&
    (!('image_mode' in binding) || binding.image_mode === real.image_mode);
}
