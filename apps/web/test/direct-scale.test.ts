import assert from "node:assert/strict";
import test from "node:test";
import { effortIndex, sliderDuration, sliderPosition, snapPosition } from "../components/kick/direct-scale.ts";

test("effort follows the pointer between marks and settles at the nearest supported level", () => {
  for (const count of [2, 3, 4, 5, 6, 7]) {
    const gap = 3000 / (count - 1);
    assert.equal(snapPosition(gap - 70, count), gap);
    assert.equal(snapPosition(gap - 71, count), gap - 71);
    assert.equal(effortIndex(gap * 0.49, count), 0);
    assert.equal(effortIndex(gap * 0.51, count), 1);
    assert.equal(effortIndex(3000, count), count - 1);
  }
});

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
