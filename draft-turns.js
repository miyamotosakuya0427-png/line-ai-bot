"use strict";

// Work for an earlier message can finish after a later one. Each message that waits
// for the AI or for JARVIS starts a turn; a turn is current only until a newer message from
// the same sender starts another one or cancels it.
function createTurns() {
  const latest = new Map();
  return {
    // Resolves to { answer, current }. Results that are not current must not be kept.
    async run(key, work) {
      const turn = Symbol("turn");
      latest.set(key, turn);
      const isCurrent = () => latest.get(key) === turn;
      try {
        return { answer: await work(), current: isCurrent() };
      } finally {
        if (isCurrent()) latest.delete(key);
      }
    },
    // Returns whether a message was still being read.
    cancel: (key) => latest.delete(key)
  };
}

const SUPERSEDED = { text: "あとから届いた操作を優先したため、この内容は使いませんでした。" };

module.exports = { createTurns, SUPERSEDED };
