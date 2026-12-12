// The marks are evenly spaced, with a linear scale between each pair.
export const directMarks = [0, 600, 1800, 3600] as const;
export const sliderMax = 3000;
const segmentWidth = sliderMax / (directMarks.length - 1);
const snapDistance = 70;

export function snapPosition(position: number, marks: number) {
  const width = sliderMax / (marks - 1);
  const nearest = Math.round(position / width) * width;
  return Math.abs(position - nearest) <= snapDistance ? nearest : position;
}

export function effortIndex(position: number, marks: number) {
  return Math.round(position * (marks - 1) / sliderMax);
}

export function sliderPosition(seconds: number) {
  const clamped = Math.max(0, Math.min(directMarks[3], seconds));
  const end = directMarks.findIndex((mark, index) => index > 0 && clamped <= mark);
  const from = directMarks[end - 1];
  return ((end - 1) + (clamped - from) / (directMarks[end] - from)) * segmentWidth;
}

export function sliderDuration(position: number) {
  const selected = snapPosition(position, directMarks.length);
  const segment = Math.min(directMarks.length - 2, Math.floor(selected / segmentWidth));
  return Math.round(directMarks[segment] +
    (selected / segmentWidth - segment) * (directMarks[segment + 1] - directMarks[segment]));
}
