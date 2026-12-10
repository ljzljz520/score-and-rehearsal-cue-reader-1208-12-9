export const PROTOCOL_VERSION = 1;

export const LANES = Object.freeze({
  SCORE: "score",
  HINT: "hint",
});

export const SCORE_TYPES = Object.freeze([
  "start",
  "note",
  "mark",
  "tail.open",
  "tail.close",
  "end",
]);

export const HINT_TYPES = Object.freeze([
  "open",
  "text",
  "close",
  "revoke",
  "hint",
]);

export const DEFAULTS = Object.freeze({
  maxFrameBytes: 1024 * 1024,
  maxHintTextBytes: 256 * 1024,
  maxIdChars: 128,
});

export const HINT_MODES = Object.freeze(["commit", "retract"]);

/**
 * Exit / stop markers that are meaningful only at the protocol layer.
 * They are deliberately NOT interpreted when they occur inside free text
 * carried by hint records.
 */
export const LITERAL_EXIT_MARKERS = Object.freeze([
  "<<END>>",
  "[EXIT]",
  "{{exit}}",
  '{"type":"end"}',
]);
