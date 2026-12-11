import assert from "node:assert/strict";
import test from "node:test";
import { sliderDuration, sliderPosition } from "../components/kick/direct-scale.ts";

test("the Direct slider accepts durations between the preset marks and snaps near each mark", () => {
  assert.deepEqual([300, 1300, 2500].map(sliderDuration), [180, 960, 2700]);
  assert.deepEqual([40, 960, 2040, 2960].map(sliderDuration), [0, 600, 1800, 3600]);
});

test("countdown position keeps moving as it crosses preset marks", () => {
  assert.deepEqual([0, 600, 1800, 3600].map(sliderPosition), [0, 1000, 2000, 3000]);
  for (const mark of [600, 1800, 3600]) {
    assert(sliderPosition(mark - 0.1) < sliderPosition(mark));
  }
});
