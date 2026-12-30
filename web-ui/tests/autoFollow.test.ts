import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  AUTO_FOLLOW_THRESHOLD_PX,
  computeFollowState,
  hasUserScrolledUp,
  isUpwardTouchDrag,
  shouldAutoScrollOnUpdate,
} from "../lib/autoFollow";

describe("autoFollow — scroll follow & floating Live pill", () => {
  it("stays pinned when at or near the bottom", () => {
    const state = computeFollowState({
      scrollTop: 950,
      scrollHeight: 1500,
      clientHeight: 500,
    });
    assert.equal(state.isAtBottom, true);
    assert.equal(state.shouldShowLivePill, false);
  });

  it("disengages follow and reveals Live pill when scrolled up past threshold", () => {
    const state = computeFollowState({
      scrollTop: 400,
      scrollHeight: 1500,
      clientHeight: 500,
    });
    assert.equal(state.isAtBottom, false);
    assert.equal(state.shouldShowLivePill, true);
    assert.equal(AUTO_FOLLOW_THRESHOLD_PX, 90);
  });

  it("auto-scrolls on streaming updates only when follow is pinned", () => {
    assert.equal(
      shouldAutoScrollOnUpdate({
        isFollowPinned: true,
        isStreaming: true,
        isUserScrolledUp: false,
      }),
      true
    );
    assert.equal(
      shouldAutoScrollOnUpdate({
        isFollowPinned: false,
        isStreaming: true,
        isUserScrolledUp: true,
      }),
      false
    );
    assert.equal(
      shouldAutoScrollOnUpdate({
        isFollowPinned: true,
        isStreaming: false,
        isUserScrolledUp: false,
      }),
      false
    );
  });

  it("detects deliberate upward scroll delta and upward touch drag even before threshold", () => {
    assert.equal(hasUserScrolledUp(900, 880), true);
    assert.equal(hasUserScrolledUp(900, 898), false);
    assert.equal(hasUserScrolledUp(900, 920), false);

    // Touch dragging finger down (increasing clientY) scrolls history UP
    assert.equal(isUpwardTouchDrag(null, 300), false);
    assert.equal(isUpwardTouchDrag(300, 315), true);
    assert.equal(isUpwardTouchDrag(300, 301), false);
    assert.equal(isUpwardTouchDrag(300, 260), false);
  });
});
