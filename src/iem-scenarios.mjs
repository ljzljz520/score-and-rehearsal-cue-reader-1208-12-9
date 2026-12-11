/**
 * Deterministic IEM acceptance scenarios.
 *
 * Every builder returns the exact JSONL wire lines plus an independently
 * authored `expect` oracle (the full-tape master). The oracle is hand-derived
 * from the narrative, never produced by IemDirector, so cut-replay alignment
 * is a genuine cross-check.
 */

export function line(obj) {
  return JSON.stringify(obj);
}

function beatLines(beats) {
  return beats.map((beat) => line({ type: "beat", lane: "iem", beat, ts: beat }));
}

/**
 * Scenario A — two same-surname musicians, 15 cues each.
 *
 * Seat 1 -> 林晚 (lin-wan), cues on even beats 2..30.
 * Seat 2 -> 林晓 (lin-xiao), cues on odd beats 1..29.
 * Many cue texts mention the *other* musician's name as a cross-wiring trap.
 * A 20-frame audience track full of look-alike prompts must never route.
 */
export function duoSurnameScenario() {
  const cueLines = [];
  const roster = [
    { type: "show.start", lane: "iem", showId: "show-duo-2025", generation: "g1" },
    {
      type: "roster",
      lane: "iem",
      roster: [
        { seat: 1, musicianId: "lin-wan", name: "林晚", instrument: "小提琴" },
        { seat: 2, musicianId: "lin-xiao", name: "林晓", instrument: "中提琴" },
      ],
    },
  ];
  cueLines.push(...roster.map(line));

  const wanTexts = [];
  const xiaoTexts = [];
  for (let k = 1; k <= 15; k++) {
    const beatWan = k * 2; // 2..30
    const beatXiao = k * 2 - 1; // 1..29
    const wanText =
      k % 3 === 0
        ? `林晚第${k}条提示：你同姓同伴林晓在2号席，注意第${beatWan}拍入口，不要串号`
        : `林晚专属第${k}条：第${beatWan}拍按谱起音，长音保持`;
    const xiaoText =
      k % 3 === 0
        ? `林晓第${k}条提示：你同姓同伴林晚在1号席，注意第${beatXiao}拍入口，不要串号`
        : `林晓专属第${k}条：第${beatXiao}拍轻起，看指挥拍点`;
    wanTexts.push(wanText);
    xiaoTexts.push(xiaoText);
    cueLines.push(
      line({ type: "cue.assign", lane: "iem", id: `lw-${String(k).padStart(2, "0")}`, seat: 1, beat: beatWan, text: wanText }),
      line({ type: "cue.assign", lane: "iem", id: `lx-${String(k).padStart(2, "0")}`, seat: 2, beat: beatXiao, text: xiaoText }),
    );
  }

  // Beat clock in musical order 1..30.
  cueLines.push(...beatLines(Array.from({ length: 30 }, (_, i) => i + 1)));

  // Foreign audience track: look-alike cue content on the forbidden lane.
  const audienceLines = [];
  for (let k = 1; k <= 20; k++) {
    audienceLines.push(
      line({
        lane: "audience",
        type: k % 2 === 0 ? "audience.cue" : "audio.marker",
        id: `aud-${String(k).padStart(2, "0")}`,
        seat: k % 2 === 0 ? 1 : 2,
        beat: k,
        text: `观众声轨假提示第${k}条：林晚/林晓都能听到的观众席播报`,
        pcm: "AAABBB",
      }),
    );
  }

  // One deterministic multiplexed ordering: one audience line after every
  // three cue lines, plus a final audience burst. This is the "hard insert
  // another track mid-stream" master tape.
  const muxLines = [];
  let audIdx = 0;
  for (let i = 0; i < cueLines.length; i++) {
    muxLines.push(cueLines[i]);
    if (i % 3 === 2 && audIdx < audienceLines.length) muxLines.push(audienceLines[audIdx++]);
  }
  while (audIdx < audienceLines.length) muxLines.push(audienceLines[audIdx++]);

  const expectedSeats = { "1": [], "2": [] };
  for (let k = 1; k <= 15; k++) {
    expectedSeats["2"].push({ cueId: `lx-${String(k).padStart(2, "0")}`, beat: k * 2 - 1, text: xiaoTexts[k - 1], name: "林晓", musicianId: "lin-xiao" });
    expectedSeats["1"].push({ cueId: `lw-${String(k).padStart(2, "0")}`, beat: k * 2, text: wanTexts[k - 1], name: "林晚", musicianId: "lin-wan" });
  }
  expectedSeats["1"].sort((a, b) => a.beat - b.beat);
  expectedSeats["2"].sort((a, b) => a.beat - b.beat);

  return {
    name: "duo-surname-15-each",
    description: "两名同姓乐手林晚/林晓各背15条提示，观众声轨严禁串入",
    cueLines,
    audienceLines,
    muxLines,
    cueJsonl: cueLines.join("\n") + "\n",
    audienceJsonl: audienceLines.join("\n") + "\n",
    muxJsonl: muxLines.join("\n") + "\n",
    expected: {
      roster: [
        { key: "1", musicianId: "lin-wan", name: "林晚", bindingVersion: 1 },
        { key: "2", musicianId: "lin-xiao", name: "林晓", bindingVersion: 1 },
      ],
      seats: expectedSeats,
      audienceSegmentsDelivered: 0,
      cueCount: 30,
      onsetCount: 30,
      foreignFrames: audienceLines.length,
    },
  };
}

/**
 * Scenario B — two musicians swap receiver numbers while auditioning; a late
 * previous-show fragmented cue and a current-show revocation close at the tail.
 *
 * The last two bytes of the tape are the closing `}\n` of the final revoke
 * frame; every adversarial cut plan (including length-2 and byte-at-a-time)
 * must reconstruct the same ledger.
 */
export function swapRaceScenario() {
  const cueLines = [];
  const push = (obj) => cueLines.push(line(obj));

  push({ type: "show.start", lane: "iem", showId: "show-current-1211", generation: "g2" });
  push({
    type: "roster",
    lane: "iem",
    roster: [
      { seat: 3, musicianId: "zhao-lei", name: "赵磊" },
      { seat: 7, musicianId: "zhao-lei-name", name: "赵蕾" },
    ],
  });

  // Pre-swap cues, routed to the original seat numbers.
  push({ type: "cue.assign", lane: "iem", id: "old-a1", seat: 3, beat: 4, text: "赵磊：第四拍进主旋律，保留旧耳返号3" });
  push({ type: "cue.assign", lane: "iem", id: "old-a2", seat: 3, beat: 8, text: "赵磊：第八拍翻谱，旧提示号 old-a2" });
  push({ type: "cue.assign", lane: "iem", id: "old-b1", seat: 7, beat: 6, text: "赵蕾：第六拍弱起，旧耳返号7" });

  // Confirmed played segments are recorded before the swap.
  push({ type: "beat", lane: "iem", beat: 4 });
  push({ type: "confirm", lane: "iem", cueId: "old-a1", seat: 3, beat: 4 });
  push({ type: "beat", lane: "iem", beat: 6 });
  push({ type: "confirm", lane: "iem", cueId: "old-b1", seat: 7, beat: 6 });
  push({ type: "beat", lane: "iem", beat: 8 });
  push({ type: "confirm", lane: "iem", cueId: "old-a2", seat: 3, beat: 8 });

  // The swap: seat 3 and seat 7 exchange musician bindings.
  push({ type: "swap", lane: "iem", swapId: "swap-zhao-1", a: 3, b: 7 });

  // Conductor is personally auditioning the swapped seat numbers while the
  // new cues are still arriving: seat 3 previews its earliest still-active
  // cue (old-a1) under the NEW binding snapshot.
  push({ type: "audition", lane: "iem", seat: 3 });
  // New valid cues follow the NEW bindings (routing is by seat key; the seat
  // now carries the other musician).
  push({ type: "cue.assign", lane: "iem", id: "new-zhaolei-1", seat: 7, beat: 12, text: "赵磊已换到7号耳返：第十二拍接副歌" });
  push({ type: "cue.assign", lane: "iem", id: "new-zhaolei2-1", seat: 3, beat: 14, text: "赵蕾已换到3号耳返：第十四拍独奏提示" });
  push({ type: "audition", lane: "iem", seat: 7, cueId: "new-zhaolei-1" });
  push({ type: "audition", lane: "iem", seat: 3, cueId: "new-zhaolei2-1" });

  push({ type: "beat", lane: "iem", beat: 12 });
  push({ type: "beat", lane: "iem", beat: 14 });

  // A current-show cue that will be revoked before its beat.
  push({ type: "cue.assign", lane: "iem", id: "cur-rev", seat: 3, beat: 16, text: "本场临时提示 cur-rev：第十六拍（随后撤回）" });

  // Late stale cue from the previous show, delivered as fragmented frames.
  // Its open/text/text/close span the tail region; beat 15 must never fire it.
  push({ type: "open", lane: "iem", id: "late-old", showId: "show-old-2024", generation: "g1", seat: 3, beat: 15 });
  push({ type: "text", lane: "iem", id: "late-old", text: "旧场残留提示：赵" });
  push({ type: "text", lane: "iem", id: "late-old", text: "磊请按去年的谱子在第十五拍进入" });
  push({ type: "close", lane: "iem", id: "late-old" });

  push({ type: "beat", lane: "iem", beat: 15 }); // stale cue: no onset
  // Current-show revocation closes the very last frame (last two bytes are
  // the closing brace + LF of this line).
  push({ type: "revoke", lane: "iem", cueId: "cur-rev" });
  push({ type: "beat", lane: "iem", beat: 16 }); // revoked cue: no onset

  const cueJsonl = cueLines.join("\n") + "\n";
  const bytes = new TextEncoder().encode(cueJsonl);

  const expectedSeats = {
    "3": [
      { cueId: "old-a1", beat: 4, text: "赵磊：第四拍进主旋律，保留旧耳返号3", name: "赵磊", musicianId: "zhao-lei", bindingVersion: 1, confirmed: true },
      { cueId: "old-a2", beat: 8, text: "赵磊：第八拍翻谱，旧提示号 old-a2", name: "赵磊", musicianId: "zhao-lei", bindingVersion: 1, confirmed: true },
      { cueId: "new-zhaolei2-1", beat: 14, text: "赵蕾已换到3号耳返：第十四拍独奏提示", name: "赵蕾", musicianId: "zhao-lei-name", bindingVersion: 2, confirmed: false },
    ],
    "7": [
      { cueId: "old-b1", beat: 6, text: "赵蕾：第六拍弱起，旧耳返号7", name: "赵蕾", musicianId: "zhao-lei-name", bindingVersion: 1, confirmed: true },
      { cueId: "new-zhaolei-1", beat: 12, text: "赵磊已换到7号耳返：第十二拍接副歌", name: "赵磊", musicianId: "zhao-lei", bindingVersion: 2, confirmed: false },
    ],
  };

  return {
    name: "swap-race-tail-interleave",
    description: "赵磊(3)/赵蕾(7)换号试听；旧场迟来碎片提示与本场撤回在尾端闭合；历史段保留旧绑定",
    cueLines,
    cueJsonl,
    byteLength: bytes.length,
    tailCut: bytes.length - 2,
    expected: {
      rosterAfterSwap: [
        { key: "3", musicianId: "zhao-lei-name", name: "赵蕾", bindingVersion: 2 },
        { key: "7", musicianId: "zhao-lei", name: "赵磊", bindingVersion: 2 },
      ],
      seats: expectedSeats,
      absentCueIds: ["late-old", "cur-rev"],
      staleCueIds: ["late-old"],
      revokedCueIds: ["cur-rev"],
      swapCount: 1,
      revokeCount: 1,
      auditionCount: 3, // one early no-op audition before cues exist is ignored? see note
      onsetCount: 5,
      confirmedSegments: 3,
      tailLastTwoBytes: [bytes[bytes.length - 2], bytes[bytes.length - 1]],
    },
  };
}

/**
 * Scenario C — editing one cue by id never moves or reorders neighbours.
 */
export function editNeighborsScenario() {
  const cueLines = [];
  const push = (obj) => cueLines.push(line(obj));
  push({ type: "show.start", lane: "iem", showId: "show-edit" });
  push({ type: "roster", lane: "iem", roster: [{ seat: 1, musicianId: "chen-zhou", name: "陈舟" }] });
  const originals = {};
  for (let i = 1; i <= 5; i++) {
    const beat = i * 10;
    const text = `相邻音符提示 n-${i} @beat${beat}`;
    originals[`n-${i}`] = { beat, text };
    push({ type: "cue.assign", lane: "iem", id: `n-${i}`, seat: 1, beat, text });
  }
  push({ type: "beat", lane: "iem", beat: 10 });
  push({ type: "beat", lane: "iem", beat: 20 });
  // Edit only the middle cue's text after the first two have sounded.
  push({ type: "cue.update", lane: "iem", cueId: "n-3", text: "第三条被修改后的正文（只改自己）" });
  push({ type: "beat", lane: "iem", beat: 30 });
  push({ type: "beat", lane: "iem", beat: 40 });
  push({ type: "beat", lane: "iem", beat: 50 });

  const cueJsonl = cueLines.join("\n") + "\n";
  const expectedSeats = {
    "1": [
      { cueId: "n-1", beat: 10, text: originals["n-1"].text },
      { cueId: "n-2", beat: 20, text: originals["n-2"].text },
      { cueId: "n-3", beat: 30, text: "第三条被修改后的正文（只改自己）" },
      { cueId: "n-4", beat: 40, text: originals["n-4"].text },
      { cueId: "n-5", beat: 50, text: originals["n-5"].text },
    ],
  };
  return {
    name: "edit-neighbors-stable",
    description: "修改任意一条提示不牵连挪动相邻提示与拍点",
    cueLines,
    cueJsonl,
    expected: { seats: expectedSeats, editedId: "n-3", neighborBeats: [10, 20, 40, 50] },
  };
}

/**
 * Scenario D — conductor workflow: assign -> send beats -> audition -> lock,
 * after which mutation commands are rejected and the fingerprint is stable.
 */
export function lockWorkflowScenario() {
  const cueLines = [];
  const push = (obj) => cueLines.push(line(obj));
  push({ type: "show.start", lane: "iem", showId: "show-lock-demo" });
  push({
    type: "roster",
    lane: "iem",
    roster: [
      { seat: 1, musicianId: "a1", name: "指挥助理甲" },
      { seat: 2, musicianId: "a2", name: "指挥助理乙" },
    ],
  });
  push({ type: "cue.assign", lane: "iem", id: "lk-1", seat: 1, beat: 4, text: "锁定前提示一" });
  push({ type: "cue.assign", lane: "iem", id: "lk-2", seat: 2, beat: 8, text: "锁定前提示二" });
  push({ type: "beat", lane: "iem", beat: 4 });
  push({ type: "beat", lane: "iem", beat: 8 });
  push({ type: "audition", lane: "iem", seat: 1, cueId: "lk-1" });
  push({ type: "audition", lane: "iem", seat: 2, cueId: "lk-2" });
  push({ type: "lock", lane: "iem", label: "本场清单锁死" });
  // Post-lock attacks / edits must be rejected.
  push({ type: "cue.assign", lane: "iem", id: "lk-after", seat: 1, beat: 12, text: "锁后新增" });
  push({ type: "cue.update", lane: "iem", cueId: "lk-1", text: "锁后篡改" });
  push({ type: "revoke", lane: "iem", cueId: "lk-2" });
  push({ type: "swap", lane: "iem", a: 1, b: 2 });
  const lockSeats = {
    "1": [{ cueId: "lk-1", beat: 4, text: "锁定前提示一" }],
    "2": [{ cueId: "lk-2", beat: 8, text: "锁定前提示二" }],
  };
  return {
    name: "lock-workflow-freeze",
    description: "挑选提示→发送拍点→亲自试听→锁死；锁后增量命令全部拒绝",
    cueLines,
    cueJsonl: cueLines.join("\n") + "\n",
    expected: {
      locked: true,
      manifestCueIds: ["lk-1", "lk-2"],
      lockedRejected: 4,
      seats: lockSeats,
      seatTracks: lockSeats,
    },
  };
}

export const ALL_SCENARIOS = [duoSurnameScenario, swapRaceScenario, editNeighborsScenario, lockWorkflowScenario];
