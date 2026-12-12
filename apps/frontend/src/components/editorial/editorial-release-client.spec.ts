import { describe, expect, it } from 'vitest';
import { canOfferEditorialRelease, editorialReleaseClient } from './editorial-release-client';
import type { EditorialReviewSnapshot } from './editorial-review-panel';

const snapshot: EditorialReviewSnapshot = {
  post_id: 'a'.repeat(32), task_id: '9072', content: { title: 'История', parts: ['Один', 'Два', 'Три'] },
  review_acknowledged: true, publishable: false, dispatch_authorized: false, remote_current_verified: false,
  live_image_preview_enabled: true,
  review: { status: 'idle', last_confirmed_state: { seq: '3', text_status: 'approved', final_approved: true,
    image_mode: 'after_text_approval', image_compatible: true, image: { revision: 1, sha256: 'c'.repeat(64) },
    rejected: false } },
};

describe('real test image release readiness', () => {
  it('requires the private image capability and compatible approved image', () => {
    expect(canOfferEditorialRelease(snapshot)).toBe(true);
    expect(canOfferEditorialRelease({ ...snapshot, live_image_preview_enabled: undefined })).toBe(false);
    expect(canOfferEditorialRelease({ ...snapshot, review: { status: 'idle', last_confirmed_state: {
      ...snapshot.review!.last_confirmed_state!, image_compatible: false,
    } } })).toBe(false);
  });

  it('accepts a queue-only no-slot state and rejects an unexpected release action', async () => {
    const client = editorialReleaseClient(async () => new Response(JSON.stringify({
      ready: false, status: 'no_slot', allowed_actions: ['queue'],
    })));
    expect(await client.preview(snapshot.post_id, snapshot.task_id)).toMatchObject({ allowed_actions: ['queue'] });
    const unsafe = editorialReleaseClient(async () => new Response(JSON.stringify({
      ready: true, status: 'available', allowed_actions: ['publish_now'],
    })));
    await expect(unsafe.preview(snapshot.post_id, snapshot.task_id)).rejects.toThrow('editorial_release_preview_untrusted');
  });
});
