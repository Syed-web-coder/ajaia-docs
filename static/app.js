// Short way to get an element by its id.
const $ = (id) => document.getElementById(id);

let me = null;        // the logged-in user
let doc = null;       // the open document
let documents = [];   // everything on the home page
let tasks = [];       // unticked checklist items from all documents
let unsaved = false;  // true when there are edits that are not saved
let saving = null;    // the save that is on its way, if there is one
let saveTimer = null; // counts down to the next autosave
let base = null;      // the text both we and the server had at doc.version
let saveNumber = 0;   // goes up with every save, so a late live update can be recognised
let lostSave = null;  // a save whose answer never arrived (the connection dropped)
let keepPrevious = false; // true when the next save replaces text that must stay in the history

// Teach Quill our fonts, sizes and link rules. schemas.py has the same lists for the server.
const SIZES = ["8pt", "9pt", "10pt", "", "12pt", "14pt", "18pt", "24pt", "30pt", "36pt"]; // "" is 11, the default
const Font = Quill.import("attributors/style/font");
const Size = Quill.import("attributors/style/size");
const Link = Quill.import("formats/link");
const Delta = Quill.import("delta"); // describes a change to a text
Font.whitelist = ["Georgia", "Times New Roman", "Verdana", "Courier New"];
Size.whitelist = SIZES.filter(Boolean);
Link.sanitize = (address) => {
  const url = address.trim().replace(/\s/g, "%20");
  if (/^(https?:\/\/|mailto:|tel:)./i.test(url) && url.length <= 2000) return url.replace(/^[a-z]+:/i, (s) => s.toLowerCase());
  if (!url || url.length > 1990 || /^[a-z][a-z0-9+.-]*:/i.test(url)) return "about:blank"; // such as "javascript:"
  return "https://" + url; // "example.com" becomes "https://example.com"
};
Quill.register({ "formats/font": Font, "formats/size": Size, "formats/link": Link }, true);

const quill = new Quill("#editor", {
  theme: "snow",
  placeholder: "Start writing...",
  // Only these formats are allowed, so pasted images and videos are dropped.
  formats: ["bold", "italic", "underline", "strike", "header", "list", "align", "indent",
            "font", "size", "color", "background", "link"],
  modules: {
    toolbar: { container: "#toolbar", handlers: { link: () => openLinkDialog() } },
    history: { userOnly: true }, // Undo only undoes your own typing, not other people's
  },
});

// Pasted text can carry formatting we don't support. Clean it, so the server never refuses a save.
quill.clipboard.addMatcher(Node.ELEMENT_NODE, (node, delta) => {
  for (const { attributes } of delta.ops) {
    if (!attributes) continue;
    if (attributes.header > 3) attributes.header = 3;
    if (attributes.indent > 8) attributes.indent = 8;
    for (const name of ["color", "background"]) {
      if (name in attributes && !/^#[0-9a-f]{6}$/i.test(attributes[name])) delete attributes[name];
    }
  }
  return delta;
});

// ---------- Helpers ----------

// Call the server. Throws an error with a readable message if it fails.
async function api(method, path, body) {
  let response;
  try {
    const isFile = body instanceof FormData; // for files the browser sets the headers itself
    response = await fetch(path, {
      method,
      headers: body && !isFile ? { "Content-Type": "application/json" } : {},
      body: body && !isFile ? JSON.stringify(body) : body,
    });
  } catch {
    throw new Error("Can't reach the server. Check your connection and try again.");
  }
  if (response.status === 204) return null;
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const text = typeof data.detail === "string" ? data.detail : "Something went wrong. Please try again.";
    const error = new Error(text);
    error.status = response.status;
    error.detail = data.detail;
    throw error;
  }
  return data;
}

function showMessage(text) {
  $("message").textContent = text || "";
  $("message").hidden = !text;
}

// Run an action, and show the message if it fails.
async function attempt(action) {
  showMessage("");
  $("note").hidden = true;
  try {
    await action();
  } catch (error) {
    if (error.status === 401) await showLogin();
    showMessage(error.message);
  }
}

function showScreen(name) {
  for (const dialog of document.querySelectorAll("dialog[open]")) dialog.close();
  if (name !== "editor") disconnect();
  document.body.dataset.screen = name; // style.css uses this to change the top bar
  for (const screen of ["login", "list", "editor"]) $(screen + "-screen").hidden = screen !== name;
}

function setUnsaved(value) {
  unsaved = value;
  $("status").textContent = value ? "Unsaved changes" : "Saved";
  $("retry").hidden = true;
}

// Show "Not saved" with a button to try again.
function setSaveFailed(buttonText) {
  $("status").textContent = "Not saved";
  $("retry").textContent = buttonText;
  $("retry").hidden = false;
}

const initial = (name) => name[0].toUpperCase();

// Finish any save that is running, then save whatever is left.
async function saveNow() {
  clearTimeout(saveTimer);
  await Promise.resolve(saving).catch(() => {});
  if (unsaved) await attempt(save);
}

// Save before leaving the document. Ask only if saving didn't work.
async function okToLeave() {
  await saveNow();
  return !unsaved || confirm("Your last changes are not saved. Leave anyway?");
}

// ---------- Login ----------

async function showLogin() {
  me = null;
  doc = null;
  unsaved = false;
  showScreen("login");
  const demo = await api("GET", "/api/demo-accounts");
  $("demo-password").textContent = demo.password;
  $("users").replaceChildren(...demo.accounts.map((account) => {
    const button = document.createElement("button");
    button.textContent = account.name;
    button.onclick = () => {
      $("email").value = account.email;
      $("password").value = demo.password;
    };
    return button;
  }));
}

$("login-form").onsubmit = (event) => {
  event.preventDefault();
  attempt(async () => {
    me = await api("POST", "/api/login", { email: $("email").value, password: $("password").value });
    $("password").value = "";
    showUser();
    await openAddress();
  });
};

$("logout").onclick = async () => {
  showProfilePanel(false);
  if (!(await okToLeave())) return;
  await attempt(async () => {
    await api("POST", "/api/logout");
    setAddress("");
    $("filter").value = "all"; // the next person starts with everything
    await showLogin();
  });
};

// ---------- Address bar ----------
// The open document is part of the address, so refresh and the browser's Back button work.

function setAddress(hash) {
  if (location.hash !== hash) history.pushState(null, "", location.pathname + hash);
}

// Show the screen that the address asks for.
async function openAddress() {
  const id = location.hash.match(/^#doc=(\d+)$/)?.[1];
  if (!id) return showList();
  try {
    await openDocument(id);
  } catch (error) {
    if (error.status !== 401) await showList(); // deleted, or not shared with this user
    throw error;
  }
}

window.addEventListener("popstate", async () => {
  if (!me) return;
  if (await okToLeave()) await attempt(openAddress);
  else setAddress(`#doc=${doc.id}`);
});

// ---------- Document lists ----------

// Draw a tiny picture of a page. Text goes in with textContent, which never runs HTML.
function drawPreview(pieces) {
  const page = document.createElement("span");
  page.className = "preview";
  page.setAttribute("aria-hidden", "true");
  let line = document.createElement("span");
  let number = 0; // position in a numbered list
  for (const { insert, attributes = {} } of pieces) {
    insert.split("\n").forEach((words, index) => {
      if (index > 0) { // a line break: finish this line and start the next
        number = attributes.list === "ordered" ? number + 1 : 0;
        if (attributes.header) line.classList.add("h" + attributes.header);
        if (attributes.align) line.style.textAlign = attributes.align;
        const marks = { ordered: `${number}. `, bullet: "\u2022 ", checked: "\u2611 ", unchecked: "\u2610 " };
        if (attributes.list) line.prepend(marks[attributes.list]);
        page.append(line);
        line = document.createElement("span");
      }
      if (words) {
        const part = document.createElement("span");
        part.textContent = words;
        for (const style of ["bold", "italic", "underline", "strike"]) {
          if (attributes[style]) part.classList.add(style);
        }
        line.append(part);
      }
    });
  }
  page.append(line);
  return page;
}

// Show the unticked checklist items from every document, a few at first.
function drawTasks(limit) {
  $("task-count").textContent = tasks.length || "";
  $("more-tasks").hidden = tasks.length <= limit;
  $("more-tasks").textContent = `Show all ${tasks.length} tasks`;
  if (tasks.length === 0) {
    const empty = document.createElement("li");
    empty.className = "muted";
    empty.textContent = "Nothing left to do. Add a checklist to any document and its open items appear here.";
    $("tasks").replaceChildren(empty);
    return;
  }
  $("tasks").replaceChildren(...tasks.slice(0, limit).map((task) => {
    const item = document.createElement("li");
    const button = document.createElement("button");
    const words = document.createElement("span");
    const from = document.createElement("span");
    words.textContent = `\u2610 ${task.text}`;
    from.className = "muted";
    from.textContent = task.document_title;
    button.append(words, from);
    button.onclick = () => attempt(() => openTask(task));
    item.append(button);
    return item;
  }));
}
$("more-tasks").onclick = () => drawTasks(Infinity);

// Open the document and select the task, so the user lands on the right line.
async function openTask(task) {
  await openDocument(task.document_id);
  const index = quill.getText().indexOf(task.text);
  if (index >= 0) {
    quill.focus();
    quill.setSelection(index, task.text.length);
    quill.scrollSelectionIntoView();
  }
}

async function drawTemplates() {
  const templates = await api("GET", "/api/templates");
  $("templates").replaceChildren(...templates.map((template) => {
    const button = document.createElement("button");
    const tile = document.createElement("span");
    tile.className = "tile";
    tile.append(drawPreview(template.preview));
    button.append(tile, template.name);
    button.onclick = () => attempt(async () => {
      showEditor(await api("POST", "/api/documents", { title: template.name, template: template.name }));
    });
    return button;
  }));
}

function fillList(element, documents, emptyText) {
  if (documents.length === 0) {
    const item = document.createElement("li");
    item.className = "muted";
    item.textContent = emptyText;
    element.replaceChildren(item);
    return;
  }
  element.replaceChildren(...documents.map((entry) => {
    const item = document.createElement("li");
    const button = document.createElement("button");
    const title = document.createElement("strong");
    const info = document.createElement("span");
    title.textContent = entry.title;
    info.className = "muted";
    const when = new Date(entry.updated_at).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
    info.textContent = entry.is_owner ? when : `Owner: ${entry.owner_name} · ${when}`;
    const access = document.createElement("span");
    access.className = "muted";
    access.textContent = !entry.is_owner ? (entry.can_edit ? "You can edit" : "View only")
      : entry.shared_with.length ? `Shared with ${entry.shared_with.join(", ")}` : "Only you";
    button.append(drawPreview(entry.preview), title, info, access);
    button.onclick = () => attempt(() => openDocument(entry.id));
    item.append(button);
    if (entry.is_owner) item.append(deleteButton(entry));
    return item;
  }));
}

function deleteButton(entry) {
  const button = document.createElement("button");
  button.className = "delete";
  button.textContent = "\u2715";
  button.title = "Delete";
  button.setAttribute("aria-label", `Delete ${entry.title}`);
  button.onclick = () => {
    if (!confirm(`Delete "${entry.title}" for everyone? This can't be undone.`)) return;
    attempt(async () => {
      await api("DELETE", `/api/documents/${entry.id}`);
      await showList();
    });
  };
  return button;
}

async function showList() {
  doc = null;
  unsaved = false;
  setAddress("");
  document.title = "Ajaia Docs";
  $("search").value = "";
  if (!$("templates").children.length) await drawTemplates();
  [documents, tasks] = await Promise.all([api("GET", "/api/documents"), api("GET", "/api/tasks")]);
  drawTasks(5);
  drawLists();
  showScreen("list");
}

function showUser() {
  const name = document.createElement("span");
  name.textContent = me.name;
  $("profile").replaceChildren(makeAvatar(me.name), name);
  $("profile-name").textContent = me.name;
  $("profile-email").textContent = me.email;
}

function showProfilePanel(open) {
  $("profile-panel").hidden = !open;
  $("profile").setAttribute("aria-expanded", String(open));
}
$("profile").onclick = () => showProfilePanel($("profile-panel").hidden);
document.addEventListener("mousedown", (event) => {
  if (!event.target.closest("#profile, #profile-panel")) showProfilePanel(false);
});
document.addEventListener("keydown", (event) => { if (event.key === "Escape") showProfilePanel(false); });

// Draw the lists, following the search box, the filter and the sort order.
function drawLists() {
  const words = $("search").value.trim().toLowerCase();
  const filter = $("filter").value;
  const found = documents.filter((d) => d.title.toLowerCase().includes(words));
  // The server already sends the last changed first.
  if ($("sort").ariaPressed === "true") {
    found.sort((a, b) => a.title.localeCompare(b.title, undefined, { numeric: true }));
  }
  const mine = found.filter((d) => d.is_owner && (filter !== "given" || d.shared_with.length > 0));
  $("owned-section").hidden = filter === "shared";
  $("shared-section").hidden = filter === "mine" || filter === "given";
  $("owned-heading").textContent = filter === "given" ? "Shared by me" : "My documents";
  fillList($("owned"), mine, words ? "No matching documents."
    : filter === "given" ? "You haven't shared any documents yet." : "Nothing yet. Create your first document above.");
  fillList($("shared"), found.filter((d) => !d.is_owner),
    words ? "No matching documents." : "Nobody has shared a document with you yet.");
}

$("filter").onchange = drawLists;
$("sort").onclick = () => {
  $("sort").ariaPressed = String($("sort").ariaPressed !== "true");
  drawLists();
};
$("view").onclick = () => { // cards or a compact list
  const asList = $("view").ariaPressed !== "true";
  $("view").ariaPressed = String(asList);
  $("list-screen").classList.toggle("compact", asList);
};
$("search").oninput = drawLists;

$("create").onclick = () => attempt(async () => {
  showEditor(await api("POST", "/api/documents", {}));
  quill.focus();
});

$("upload").onclick = () => $("file").click();

$("file").onchange = () => attempt(async () => {
  const form = new FormData();
  form.append("file", $("file").files[0]);
  $("file").value = ""; // so the same file can be chosen again
  $("upload").disabled = true;
  $("upload-label").textContent = "Uploading...";
  try {
    const created = await api("POST", "/api/documents/import", form);
    showEditor(created);
    $("note").textContent = `Imported "${created.title}". ${created.notes.join(" ")}`;
    $("note").hidden = false;
  } finally {
    $("upload").disabled = false;
    $("upload-label").textContent = "Upload a file";
  }
});

// ---------- Editor ----------

async function openDocument(id) {
  showEditor(await api("GET", `/api/documents/${id}`));
}

function showEditor(opened) {
  doc = opened;
  setAddress(`#doc=${doc.id}`);
  keepPrevious = false;
  lostSave = null;
  clearTimeout(saveTimer);
  $("title").value = doc.title;
  $("title").readOnly = !doc.is_owner;
  $("share").hidden = !doc.is_owner;
  $("owner-note").textContent = doc.is_owner
    ? "" : `Shared by ${doc.owner_name} · ${doc.can_edit ? "you can edit" : "view only"}`;
  document.body.classList.toggle("view-only", !doc.can_edit); // style.css hides the editing tools
  quill.enable(doc.can_edit);
  document.title = `${doc.title} - Ajaia Docs`;
  quill.setContents(doc.content);
  base = quill.getContents();
  quill.history.clear(); // so Undo can't bring back the previous document
  setUnsaved(false);
  if (!doc.can_edit) $("status").textContent = "View only";
  countWords();
  fitTitle();
  showScreen("editor");
  window.scrollTo(0, 0);
  connect();
}

function countWords() {
  const words = quill.getText().split(/\s+/).filter(Boolean).length;
  $("words").textContent = words === 1 ? "1 word" : `${words} words`;
}

// Make the title box as wide as its text.
function fitTitle() {
  $("title").style.width = `${Math.min(Math.max($("title").value.length + 2, 10), 60)}ch`;
}
$("title").oninput = fitTitle;

$("undo").onclick = () => quill.history.undo();
$("redo").onclick = () => quill.history.redo();
$("print").onclick = () => window.print();

// The − and + buttons beside the text size.
function stepSize(step) {
  quill.focus();
  const now = SIZES.indexOf(quill.getFormat().size || "");
  const next = SIZES[Math.min(Math.max((now < 0 ? 3 : now) + step, 0), SIZES.length - 1)];
  quill.format("size", next || false, "user");
}
$("smaller").onclick = () => stepSize(-1);
$("bigger").onclick = () => stepSize(1);

function setZoom(percent) {
  $("editor").style.zoom = percent / 100;
  document.querySelector("select.zoom").value = percent;
  document.querySelector(".zoom .ql-picker-label").dataset.label = `${percent}%`;
  drawCursors();
}
document.querySelector("select.zoom").onchange = (event) => setZoom(event.target.value);

// ---------- Links ----------

let linkRange = null; // where the link will go

function openLinkDialog() {
  quill.focus();
  linkRange = quill.getSelection();
  $("link-text").value = quill.getText(linkRange.index, linkRange.length).trim();
  $("link-text").disabled = linkRange.length > 0; // selected text keeps its words and formatting
  $("link-url").value = quill.getFormat(linkRange).link || "";
  $("link-dialog").showModal();
  $("link-url").focus();
}

$("link-form").onsubmit = () => {
  const link = Link.sanitize($("link-url").value);
  if (linkRange.length > 0) {
    quill.formatText(linkRange.index, linkRange.length, "link", link, "user");
  } else {
    const words = $("link-text").value.trim() || $("link-url").value.trim();
    quill.insertText(linkRange.index, words, { link }, "user");
    quill.setSelection(linkRange.index + words.length, 0);
  }
};
$("link-cancel").onclick = () => $("link-dialog").close();

// Autosave: wait until the user stops typing for a moment, then save.
// When someone else is here, don't wait for a pause: send the text a few times a second.
const together = () => $("here").textContent !== "";
function autosaveIn(seconds) {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveTimer = null;
    attempt(save);
  }, seconds * 1000);
}

function autosaveSoon() {
  if (!together()) autosaveIn(2);             // typing again restarts the 2 seconds
  else if (!saveTimer) autosaveIn(0.15);      // typing again does not delay it
}

quill.on("text-change", (delta, old, source) => {
  countWords();
  if (source !== "user") return;
  setUnsaved(true);
  setUnsaved(true);
  autosaveSoon();
});

// Only one save runs at a time. A second call waits for the first one.
function save() {
  if (!doc?.can_edit) return;
  clearTimeout(saveTimer);
  saveTimer = null;
  if (!saving) saving = sendSave().finally(() => { saving = null; });
  return saving;
}

async function sendSave() {
  $("status").textContent = "Saving...";
  saveNumber += 1;
  const id = doc.id;
  let sent;
  try {
    // If someone else saved first, merge their text into ours and try again.
    for (let tries = 0; ; tries += 1) {
      sent = quill.getContents();
      try {
        const saved = await api("PUT", `/api/documents/${id}`, {
          content: sent, base_version: doc.version, keep_previous: keepPrevious, tab: TAB,
        });
        doc.version = saved.version;
        break;
      } catch (error) {
        if (error.status !== 409 || tries === 5) throw error;
        const latest = await api("GET", `/api/documents/${id}`);
        merge(latest.content, latest.version);
      }
    }
    base = sent;
    lostSave = null;
    keepPrevious = false;
    // If the user kept typing during the save, those words still need saving.
    setUnsaved(base.diff(quill.getContents()).ops.length > 0);
    if (unsaved) autosaveSoon();
    else sendCursor();
    if (missedUpdate) checkLive();
  } catch (error) {
    setSaveFailed("Try again");
    if (!error.status) { // the connection dropped, so try again soon
      lostSave = sent;
      autosaveIn(10);
    }
    throw error;
  }
}

// ---------- Working together ----------

// Bring someone else's saved text into the editor without losing what we typed.
// We know the last text we both had (base), so we can work out both changes:
// what they did and what we did. Quill adjusts their change to fit around ours.
function merge(content, version) {
  const theirText = new Delta(content.ops);
  if (lostSave && lostSave.diff(theirText).ops.length === 0) {
    base = lostSave; // it is our own save, which did reach the server
    lostSave = null;
  }
  const theirs = base.diff(theirText);
  const ours = base.diff(quill.getContents());
  quill.updateContents(ours.transform(theirs, false)); // the cursor stays where it was
  base = theirText;
  doc.version = version;
}

const TAB = Math.random().toString(36).slice(2); // tells this browser tab apart from others
let socket = null;        // the open connection to the server
let missedUpdate = false; // new text arrived while we were busy saving
let liveTimer = null;

// Show who else has this document open right now. Pointing at a circle shows who it is.
function drawPeopleHere(people) {
  // One circle per person, even if they have the document open in two tabs.
  const others = [...new Map(people.map((person) => [person.email, person])).values()]
    .filter((person) => person.email !== me?.email);
  const names = others.map((person) => person.name);
  const text = names.length === 0 ? "" : names.length === 1 ? `${names[0]} is here` : `${names.join(" and ")} are here`;
  if ($("here").textContent !== text) $("here").textContent = text;
  $("here-avatars").replaceChildren(...others.map((person) => {
    const avatar = makeAvatar(person.name);
    avatar.tabIndex = 0; // so the label also works with the keyboard
    avatar.dataset.label = `${person.name}\n${person.email}`;
    avatar.setAttribute("role", "img");
    avatar.setAttribute("aria-label", `${person.name}, ${person.email}, is here now`);
    return avatar;
  }));
}

// Open the connection for this document. If it breaks, try again after 2 seconds.
function connect() {
  disconnect();
  const id = doc.id;
  const mine = new WebSocket(`${location.origin.replace(/^http/, "ws")}/api/documents/${id}/socket?tab=${TAB}`);
  socket = mine;
  mine.onopen = () => { checkLive(); sendCursor(); };
  mine.onmessage = (event) => {
    if (socket === mine) receive(JSON.parse(event.data));
  };
  mine.onclose = () => {
    if (socket !== mine) return; // we closed it ourselves
    disconnect();
    checkLive(); // finds out if we lost access
    setTimeout(() => { if (doc?.id === id && !socket) connect(); }, 2000);
  };
}

function disconnect() {
  const old = socket;
  socket = null;
  old?.close();
  drawPeopleHere([]);
  cursors.clear();
  drawCursors();
}

function receive(message) {
  if (message.type === "people") {
    drawPeopleHere(message.people);
    const tabs = message.people.map((person) => person.tab);
    for (const tab of cursors.keys()) if (!tabs.includes(tab)) cursors.delete(tab);
    drawCursors();
    sendCursor(); // so someone who just arrived sees where we are
  } else if (message.type === "saved") {
    const typist = cursors.get(message.tab);
    if (typist) typist.movedAt = Date.now(); // typing counts as moving, so their name shows
    if (saving) missedUpdate = true; // look again when our own save is done
    else if (message.version > doc.version) merge(message.content, message.version);
  } else if (message.type === "cursor") {
    const before = cursors.get(message.tab);
    const moved = !before || before.index !== message.index || before.length !== message.length;
    cursors.set(message.tab, { ...message, movedAt: moved ? Date.now() : before.movedAt });
    drawCursors();
    setTimeout(drawCursors, LABEL_MS + 50); // hides the name again
  }
}

// A backup every few seconds, in case the connection missed something.
async function checkLive() {
  clearTimeout(liveTimer);
  if (!doc) return;
  const id = doc.id;
  try {
    if (!document.hidden) { // a tab in the background doesn't need updates
      missedUpdate = false;
      const numberBefore = saveNumber;
      const latest = await api("GET", `/api/documents/${id}/live?version=${doc.version}`);
      if (doc?.id !== id) return; // the user has moved on to another document
      // Ignore the text if we saved in the meantime, because it could be our own.
      if (latest.content && latest.version > doc.version) {
        if (!saving && saveNumber === numberBefore) merge(latest.content, latest.version);
        else missedUpdate = true;
      }
      if (latest.can_edit !== doc.can_edit) { // the owner changed our role
        await openDocument(id);
        $("note").textContent = latest.can_edit ? "You can now edit this document." : "You now have view-only access.";
        $("note").hidden = false;
        return;
      }
      if (!doc.is_owner && latest.title !== doc.title) {
        doc.title = latest.title;
        $("title").value = latest.title;
        fitTitle();
      }
    }
  } catch (error) {
    if (doc?.id !== id) return;
    if (error.status === 404 || error.status === 401) {
      unsaved = false;
      clearTimeout(saveTimer);
      await attempt(showList);
      showMessage("You no longer have access to that document. It was deleted, or sharing was removed.");
      return;
    }
  }
  clearTimeout(liveTimer);
  liveTimer = setTimeout(checkLive, missedUpdate ? 200 : 5000);
}
document.addEventListener("visibilitychange", () => { if (!document.hidden) checkLive(); });

// ---------- Other people's cursors ----------

const LABEL_MS = 2000; // the name shows this long after a cursor moves, so it doesn't cover text
const cursors = new Map(); // {tab: {name, index, length, movedAt}}
const cursorLayer = document.createElement("div");
cursorLayer.id = "cursors";
quill.container.append(cursorLayer);

// Only send our cursor when everything is saved. Otherwise the others don't have
// the same text yet, and the position would point to the wrong place.
function sendCursor() {
  const range = quill.getSelection();
  if (range && !unsaved && socket?.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify({ index: range.index, length: range.length }));
  }
}

function drawCursors() {
  const zoom = Number($("editor").style.zoom || 1);
  cursorLayer.replaceChildren(...[...cursors.values()].map((cursor) => {
    const place = quill.getBounds(Math.min(cursor.index + cursor.length, quill.getLength() - 1));
    const line = document.createElement("span");
    const name = document.createElement("span");
    line.className = "cursor";
    line.style.left = `${place.left / zoom}px`;
    line.style.top = `${place.top / zoom}px`;
    line.style.height = `${place.height / zoom}px`;
    line.style.background = name.style.background = colourOf(cursor.name);
    name.textContent = cursor.name;
    name.hidden = Date.now() - cursor.movedAt > LABEL_MS;
    line.append(name);
    return line;
  }));
}

quill.on("selection-change", sendCursor);
quill.on("text-change", (change) => {
  if (!cursors.size) return;
  for (const cursor of cursors.values()) cursor.index = change.transformPosition(cursor.index);
  drawCursors();
});
window.addEventListener("resize", drawCursors);


$("retry").onclick = () => attempt(save);

document.addEventListener("keydown", (event) => {
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") {
    event.preventDefault();
    if (!$("editor-screen").hidden && !document.querySelector("dialog[open]")) attempt(save);
  }
});

$("back").onclick = async () => { if (await okToLeave()) await attempt(showList); };

// Rename when the owner leaves the title box or presses Enter.
$("title").onchange = () => attempt(async () => {
  try {
    const renamed = await api("PATCH", `/api/documents/${doc.id}`, { title: $("title").value });
    doc.title = renamed.title;
    document.title = `${doc.title} - Ajaia Docs`;
  } catch (error) {
    if (error.status === 422) error.message = "The title can't be empty.";
    throw error;
  } finally {
    if (doc) $("title").value = doc.title; // after a failure, go back to the old title
    fitTitle();
  }
});
$("title").onkeydown = (event) => { if (event.key === "Enter") $("title").blur(); };

// The browser's own warning when closing the tab with unsaved changes.
window.addEventListener("beforeunload", (event) => { if (unsaved) event.preventDefault(); });

// ---------- Version history ----------

const oldVersion = new Quill("#old-version", { theme: "snow", readOnly: true, modules: { toolbar: false } });

async function showVersion(id) {
  const version = await api("GET", `/api/documents/${doc.id}/versions/${id}`);
  oldVersion.setContents(version.content);
  for (const button of $("versions").children) {
    button.setAttribute("aria-pressed", String(button.dataset.id === String(id)));
  }
}

$("history").onclick = async () => {
  await saveNow(); // so the list includes the latest text
  await attempt(async () => {
    const versions = await api("GET", `/api/documents/${doc.id}/versions`);
    if (versions.length === 0) throw new Error("No history yet. It starts when you edit this document.");
    $("versions").replaceChildren(...versions.map((version, number) => {
      const button = document.createElement("button");
      const who = document.createElement("span");
      button.dataset.id = version.id;
      button.textContent = new Date(version.saved_at).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
      who.className = "muted";
      who.textContent = number === 0 ? `${version.saved_by} · latest` : version.saved_by;
      button.append(who);
      button.onclick = () => attempt(() => showVersion(version.id));
      return button;
    }));
    await showVersion(versions[0].id);
    $("history-dialog").showModal();
  });
};

// Restoring is a normal save of the old text. The text it replaces stays in the history.
$("restore").onclick = () => {
  $("history-dialog").close();
  quill.setContents(oldVersion.getContents());
  setUnsaved(true);
  keepPrevious = true;
  attempt(save);
};
$("history-close").onclick = () => $("history-dialog").close();

// ---------- Sharing ----------

let everyone = []; // all users except me
let sharedIds = []; // who already has access

// The same person always gets the same colour. Blue is left out, because it is the app's own colour.
const colourOf = (name) => ["#0b7a5e", "#a83279", "#b3541e", "#6a3fb5", "#8a6500"][name.charCodeAt(0) % 5];

function makeAvatar(name) {
  const avatar = document.createElement("span");
  avatar.className = "avatar";
  avatar.textContent = initial(name);
  avatar.style.background = colourOf(name);
  return avatar;
}

// One row: initial, name, email, and something on the right.
function personRow(person, right) {
  const row = document.createElement("li");
  const who = document.createElement("span");
  const name = document.createElement("strong");
  const email = document.createElement("span");
  row.className = "person";
  who.className = "who";
  email.className = "muted";
  name.textContent = person.id === me.id ? `${person.name} (you)` : person.name;
  email.textContent = person.email;
  who.append(name, email);
  row.append(makeAvatar(person.name), who, ...right);
  return row;
}

function label(text) {
  const element = document.createElement("span");
  element.className = "muted";
  element.textContent = text;
  return element;
}

const CAN_DO = { editor: "read and edit", viewer: "read, but not change," };

// The Viewer or Editor choice beside a person.
function roleMenu(person) {
  const menu = document.createElement("select");
  menu.append(new Option("Viewer", "viewer"), new Option("Editor", "editor"));
  menu.value = person.role;
  menu.setAttribute("aria-label", `What ${person.name} can do`);
  menu.onchange = () => shareAction(() => giveAccess(person, menu.value));
  return menu;
}

function actionButton(text, description, action) {
  const button = document.createElement("button");
  button.textContent = text;
  button.setAttribute("aria-label", description);
  button.onclick = () => shareAction(action);
  return button;
}

function showShareMessage(text, failed = false) {
  $("share-message").textContent = text;
  $("share-message").classList.toggle("failed", failed);
  $("share-message").hidden = !text;
}

// Errors must show inside the box, because the box covers the normal message area.
async function shareAction(action) {
  try {
    await action();
  } catch (error) {
    showShareMessage(error.message, true);
  }
}

async function refreshPeople() {
  const shared = await api("GET", `/api/documents/${doc.id}/shares`);
  sharedIds = shared.map((person) => person.id);
  doc.shared_with = shared.map((person) => person.name);
  $("people").replaceChildren(
    personRow(me, [label("Owner")]),
    ...shared.map((person) => personRow(person, [
      roleMenu(person),
      actionButton("Remove", `Remove ${person.name}`, async () => {
        await api("DELETE", `/api/documents/${doc.id}/shares/${person.id}`);
        await refreshPeople();
        showShareMessage(`${person.name} can no longer open this document.`);
      }),
    ])),
  );
  drawMatches();
}

// People who can still be added, narrowed down by what was typed.
function drawMatches() {
  const words = $("share-search").value.trim().toLowerCase();
  const found = everyone.filter((person) => !sharedIds.includes(person.id)
    && `${person.name} ${person.email}`.toLowerCase().includes(words));
  $("share-matches").replaceChildren(...found.slice(0, 5).map((person) => personRow(person, [
    actionButton("Add", `Add ${person.name}`, () => giveAccess(person, $("share-role").value)),
  ])));
  if (found.length === 0 && words) {
    const already = everyone.some((person) => sharedIds.includes(person.id)
      && `${person.name} ${person.email}`.toLowerCase().includes(words));
    const item = document.createElement("li");
    item.className = "muted";
    item.textContent = already ? "This person already has access." : "No account found with that name or email.";
    $("share-matches").append(item);
  }
}

async function giveAccess(person, role) {
  await api("POST", `/api/documents/${doc.id}/shares`, { user_id: person.id, role });
  $("share-search").value = "";
  await refreshPeople();
  showShareMessage(`${person.name} can now ${CAN_DO[role]} this document.`);
}

$("share-search").oninput = drawMatches;
$("share-search").onkeydown = (event) => {
  if (event.key !== "Enter") return;
  event.preventDefault();
  $("share-matches").querySelector("button")?.click(); // Enter adds the first match
};

$("share").onclick = () => attempt(async () => {
  $("share-title").textContent = `Share "${doc.title}"`;
  $("share-search").value = "";
  showShareMessage("");
  everyone = (await api("GET", "/api/users")).filter((person) => person.id !== me.id);
  await refreshPeople();
  $("share-dialog").showModal();
});

$("copy-link").onclick = () => shareAction(async () => {
  try {
    await navigator.clipboard.writeText(location.href);
  } catch {
    throw new Error(`Couldn't copy it. The link is ${location.href}`);
  }
  showShareMessage("Link copied. Only people with access can open it.");
});
$("share-close").onclick = () => $("share-dialog").close();

// ---------- Start ----------

attempt(async () => {
  try {
    me = await api("GET", "/api/me");
  } catch (error) {
    if (error.status === 401) return showLogin();
    throw error;
  }
  showUser();
  await openAddress();
});
