import assert from "node:assert/strict";

export interface RecordingView { id: string; state: string; mediaId?: string | null; failureCode?: string | null }
export interface SnapshotView { mediaId: string; mimeType: string; fileSize: number; width: number; height: number }
export interface MediaItem { id: string; mimeType?: string; fileSize?: number; origin?: string }

export function trackRecording(recording: RecordingView, allowInterruptedFailure: boolean, mediaIds: Set<string>): void {
  if (allowInterruptedFailure && recording.state === "failed") {
    assert.ok(!recording.mediaId, "Failed interrupted recording unexpectedly published Media");
    return;
  }

  assert.equal(recording.state, "ready", recording.failureCode ?? "Recording did not finalize successfully");
  assert.ok(recording.mediaId, "Recording did not publish Media");
  mediaIds.add(recording.mediaId);
}

export function trackSnapshot(snapshot: SnapshotView, mediaIds: Set<string>): void {
  assert.equal(snapshot.mimeType, "image/jpeg");
  assert.ok(snapshot.fileSize > 0 && snapshot.width > 0 && snapshot.height > 0);
  mediaIds.add(snapshot.mediaId);
}

export function assertDeviceMediaListed(
  items: readonly MediaItem[],
  recording: RecordingView,
  snapshot: SnapshotView,
): void {
  const isListed = (id: string) => items.some(item => item.id === id && item.origin === "connected_device");
  if (recording.mediaId) {
    assert.ok(isListed(recording.mediaId), "Recording is missing from the connected device library");
  }
  assert.ok(isListed(snapshot.mediaId), "Snapshot is missing from the connected device library");
}
