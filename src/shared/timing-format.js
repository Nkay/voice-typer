const seconds = (ms, digits = 2) => `${(ms / 1000).toFixed(digits)} s`;

// `onPath` is false for a model whose answer the typed text did not wait for.
function modelRow(model, anyTyped) {
  const row = {
    label: model.label,
    value: model.ms == null ? "–" : seconds(model.ms),
    note: "",
    ms: model.ms,
    onPath: model.typed || !anyTyped,
    text: model.text,
  };
  switch (model.status) {
    case "ok":
      row.note = model.typed ? "typed" : "answered later";
      break;
    case "empty":
      row.note = "heard nothing";
      break;
    case "failed":
      row.note = `failed (${model.error || "ERROR"})`;
      break;
    case "pending":
      row.value = "…";
      row.note = "no answer yet";
      break;
    default:
      row.note = "no answer";
  }
  if (model.primary) row.note = `primary, ${row.note}`;
  return row;
}

// Turns one entry of the timing history into the lines of the history window:
// one row for each step, in the order the steps happen.
function describeTiming(entry) {
  const typed = entry.typingMs != null;
  // The text waits only for the model that was typed. When no model gave a
  // text, the dictation waited for all of them.
  const anyTyped = entry.models.some((m) => m.typed);
  const rows = [
    { label: "audio ready", value: seconds(entry.audioMs), note: "", ms: entry.audioMs },
    { label: "queue wait", value: seconds(entry.queueMs), note: "", ms: entry.queueMs },
    ...entry.models.map((model) => modelRow(model, anyTyped)),
  ];
  if (entry.primaryWaitMs != null) {
    rows.push({ label: "wait for primary", value: seconds(entry.primaryWaitMs), note: "", ms: entry.primaryWaitMs });
  }
  if (entry.cloudWaitMs != null) {
    rows.push({ label: "wait for cloud models", value: seconds(entry.cloudWaitMs), note: "", ms: entry.cloudWaitMs });
  }
  if (entry.mergeWaitMs != null) {
    rows.push({ label: "wait for other models", value: seconds(entry.mergeWaitMs), note: "", ms: entry.mergeWaitMs });
  }
  if (entry.mergeMs != null) {
    rows.push({
      label: "merge",
      value: seconds(entry.mergeMs),
      note: entry.mergeFailed ? "failed" : "",
      ms: entry.mergeMs,
      text: entry.mergeText,
    });
  }
  if (entry.summaryMs != null) {
    rows.push({
      label: "summary",
      value: seconds(entry.summaryMs),
      note: entry.summaryFailed ? "failed" : "",
      ms: entry.summaryMs,
      text: entry.summaryText,
    });
  }
  if (typed) {
    // Live text is typed during the hold, so only the end of it is measured.
    rows.push({
      label: entry.clipboard ? "copy to the clipboard" : entry.live ? "typing after the last answer" : "typing",
      value: seconds(entry.typingMs),
      note: entry.live ? `${entry.chars} characters in total, typed live` : `${entry.chars} characters`,
      ms: entry.typingMs,
      text: entry.text,
    });
  }

  const slowest = rows
    .filter((row) => row.ms != null && row.onPath !== false)
    .reduce((max, row) => (max === null || row.ms > max.ms ? row : max), null);

  // A retry in the history window has no release; its time counts from the click.
  const after = `${seconds(entry.totalMs, 1)} after ${entry.retry ? "the start" : "release"}`;
  return {
    at: entry.at,
    summary:
      `recorded ${seconds(entry.recordMs, 1)} · ` +
      (entry.retry ? "retry · " : "") +
      (typed ? `typing finished ${after}` : `nothing typed, ended ${after}`),
    rows: rows.map((row) => ({
      label: row.label,
      value: row.value,
      note: row.note,
      slowest: row === slowest && row.ms > 0,
      text: row.text || "",
    })),
    recording: entry.recording || null,
  };
}

module.exports = { describeTiming };
