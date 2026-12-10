function cell(className, text) {
  const td = document.createElement("td");
  td.className = className;
  td.textContent = text;
  return td;
}

// The list on the screen, and the recordings that a retry works on.
let shown = [];
const retrying = new Set();

// `list` holds one view per dictation, made by describeTiming in the main process.
function render(list) {
  shown = list;
  const container = document.getElementById("list");
  container.replaceChildren();
  document.getElementById("empty").hidden = list.length > 0;

  for (const view of list) {
    const entry = document.createElement("div");
    entry.className = "entry";

    const title = document.createElement("h2");
    title.textContent = new Date(view.at).toLocaleString();
    const summary = document.createElement("div");
    summary.className = "summary";
    summary.textContent = view.summary;

    const table = document.createElement("table");
    for (const row of view.rows) {
      const tr = document.createElement("tr");
      if (row.slowest) tr.className = "slowest";
      tr.append(cell("label", row.label), cell("value", row.value), cell("note", row.note));
      table.appendChild(tr);
      if (row.text) {
        const textRow = document.createElement("tr");
        const text = cell("text", row.text);
        text.colSpan = 3;
        textRow.appendChild(text);
        table.appendChild(textRow);
      }
    }

    entry.append(title, summary);
    if (view.recording) {
      const play = document.createElement("button");
      play.textContent = "Play recording";
      play.addEventListener("click", () => playRecording(view.recording));
      const busy = retrying.has(view.recording);
      const retry = document.createElement("button");
      retry.textContent = busy ? "Retrying…" : "Retry";
      retry.disabled = busy;
      retry.title = "Transcribe the recording again and copy the text to the clipboard";
      retry.addEventListener("click", () => retryRecording(view.recording));
      entry.append(play, retry);
    }
    entry.appendChild(table);
    container.appendChild(entry);
  }
}

// One player for all entries, outside the list: a new dictation renders the
// list again and must not stop the playback.
async function playRecording(name) {
  const bytes = await window.historyAPI.audio(name);
  const player = document.getElementById("player");
  player.pause();
  if (player.src) URL.revokeObjectURL(player.src);
  if (!bytes) {
    player.removeAttribute("src");
    player.hidden = true;
    alert("The recording is no longer there.");
    return;
  }
  player.src = URL.createObjectURL(new Blob([bytes], { type: "audio/wav" }));
  player.hidden = false;
  player.play().catch(() => {});
}

// The result is a new entry at the top of the list; its text is on the clipboard.
async function retryRecording(name) {
  retrying.add(name);
  render(shown);
  let found = false;
  try {
    found = await window.historyAPI.retry(name);
  } finally {
    retrying.delete(name);
    render(shown);
  }
  if (!found) alert("The recording is no longer there.");
}

window.historyAPI.onChanged(render);
document.getElementById("folder").addEventListener("click", () => window.historyAPI.openFolder());
window.historyAPI.get().then(render);
document.getElementById("clear").addEventListener("click", () => window.historyAPI.clear());
