// Short way to get an element by its id.
const $ = (id) => document.getElementById(id);

let me = null;        // the logged-in user
let doc = null;       // the open document
let documents = [];   // everything on the home page
let unsaved = false;  // true when there are edits that are not saved
let saving = null;    // the save that is on its way, if there is one
let saveTimer = null; // counts down to the next autosave
let conflict = false; // true while the user still has to choose a version
let latestVersion = null; // the version someone else saved, during a conflict

const quill = new Quill("#editor", {
  theme: "snow",
  placeholder: "Start writing...",
  // Only these formats are allowed, so pasted colours, images and links are dropped.
  formats: ["bold", "italic", "underline", "strike", "header", "list", "align"],
  modules: { toolbar: "#toolbar" }, // the buttons are in index.html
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

// Save before leaving the document. Ask only if saving didn't work.
async function okToLeave() {
  clearTimeout(saveTimer);
  await saving;
  if (unsaved && !conflict) await attempt(save);
  return !unsaved || confirm("Your last changes are not saved. Leave anyway?");
}

// ---------- Login ----------

async function showLogin() {
  me = null;
  doc = null;
  unsaved = false;
  const users = await api("GET", "/api/users");
  $("users").replaceChildren(...users.map((user) => {
    const button = document.createElement("button");
    const avatar = document.createElement("span");
    avatar.className = "avatar";
    avatar.textContent = initial(user.name);
    button.append(avatar, user.name);
    button.onclick = () => attempt(async () => {
      me = await api("POST", "/api/login", { user_id: user.id });
      await showList();
    });
    return button;
  }));
  showScreen("login");
}

$("logout").onclick = async () => {
  if (!(await okToLeave())) return;
  await attempt(async () => {
    await api("POST", "/api/logout");
    await showLogin();
  });
};

// ---------- Document lists ----------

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
    const preview = document.createElement("span");
    const title = document.createElement("strong");
    const info = document.createElement("span");
    preview.className = "preview";
    preview.textContent = entry.preview; // textContent never runs HTML, so this is safe to show
    preview.setAttribute("aria-hidden", "true");
    title.textContent = entry.title;
    info.className = "muted";
    const when = new Date(entry.updated_at).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
    info.textContent = entry.is_owner ? when : `${entry.owner_name} · ${when}`;
    button.append(preview, title, info);
    button.onclick = () => attempt(() => openDocument(entry.id));
    item.append(button);
    return item;
  }));
}

async function showList() {
  doc = null;
  unsaved = false;
  document.title = "Ajaia Docs";
  $("search").value = "";
  showUser();
  documents = await api("GET", "/api/documents");
  drawLists();
  showScreen("list");
}

function showUser() {
  $("logout").textContent = initial(me.name);
  $("logout").title = `${me.name} (${me.email}). Click to switch user.`;
  $("logout").setAttribute("aria-label", `Signed in as ${me.name}. Switch user`);
}

// Draw both lists, keeping only titles that match the search box.
function drawLists() {
  const words = $("search").value.trim().toLowerCase();
  const found = documents.filter((d) => d.title.toLowerCase().includes(words));
  fillList($("owned"), found.filter((d) => d.is_owner),
    words ? "No matching documents." : "Nothing yet. Create your first document above.");
  fillList($("shared"), found.filter((d) => !d.is_owner),
    words ? "No matching documents." : "Nobody has shared a document with you yet.");
}

$("search").oninput = drawLists;

$("create").onclick = () => attempt(async () => {
  showEditor(await api("POST", "/api/documents", { title: "Untitled document" }));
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
  conflict = false;
  clearTimeout(saveTimer);
  $("title").value = doc.title;
  $("title").readOnly = !doc.is_owner;
  $("share").hidden = !doc.is_owner;
  $("owner-note").textContent = doc.is_owner
    ? "Owned by you" : `Shared by ${doc.owner_name} · you can edit`;
  document.title = `${doc.title} - Ajaia Docs`;
  quill.setContents(doc.content);
  quill.history.clear(); // so Undo can't bring back the previous document
  setUnsaved(false);
  countWords();
  fitTitle();
  showScreen("editor");
  window.scrollTo(0, 0);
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

// Autosave: wait until the user stops typing for 2 seconds, then save.
function autosaveIn(seconds) {
  clearTimeout(saveTimer);
  if (!conflict) saveTimer = setTimeout(() => attempt(save), seconds * 1000);
}

quill.on("text-change", (delta, old, source) => {
  countWords();
  if (source !== "user") return;
  setUnsaved(true);
  autosaveIn(2);
});

// Only one save runs at a time. A second call waits for the first one.
function save() {
  if (!doc) return;
  clearTimeout(saveTimer);
  if (!saving) saving = sendSave().finally(() => { saving = null; });
  return saving;
}

async function sendSave() {
  $("status").textContent = "Saving...";
  const sent = quill.getContents();
  try {
    const saved = await api("PUT", `/api/documents/${doc.id}`, { content: sent, base_version: doc.version });
    doc.version = saved.version;
    conflict = false;
    // If the user kept typing during the save, those words still need saving.
    setUnsaved(JSON.stringify(sent) !== JSON.stringify(quill.getContents()));
    if (unsaved) autosaveIn(2);
  } catch (error) {
    setSaveFailed(error.status === 409 ? "Choose a version" : "Try again");
    if (error.status === 409) {
      conflict = true; // autosave stops until the user chooses a version
      latestVersion = error.detail.current_version;
      $("conflict-dialog").showModal();
      return;
    }
    if (!error.status) autosaveIn(10); // the connection dropped, so try again soon
    throw error;
  }
}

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

// ---------- Save conflict ----------

$("load-latest").onclick = () => {
  $("conflict-dialog").close();
  attempt(() => openDocument(doc.id));
};

$("keep-mine").onclick = () => {
  $("conflict-dialog").close();
  doc.version = latestVersion; // "I have seen their version, and I still want mine"
  attempt(save);
};

$("conflict-cancel").onclick = () => $("conflict-dialog").close();

// ---------- Sharing ----------

async function refreshPeople() {
  const users = await api("GET", "/api/users");
  const shares = await api("GET", `/api/documents/${doc.id}/shares`);
  const sharedIds = shares.map((person) => person.id);
  $("people").replaceChildren(...users.filter((user) => user.id !== me.id).map((user) => {
    const item = document.createElement("li");
    const button = document.createElement("button");
    const hasAccess = sharedIds.includes(user.id);
    item.textContent = `${user.name} (${user.email})`;
    button.textContent = hasAccess ? "Remove" : "Share";
    button.setAttribute("aria-label", `${button.textContent} ${user.name}`);
    button.onclick = () => attempt(async () => {
      if (hasAccess) await api("DELETE", `/api/documents/${doc.id}/shares/${user.id}`);
      else await api("POST", `/api/documents/${doc.id}/shares`, { user_id: user.id });
      await refreshPeople();
    });
    item.append(button);
    return item;
  }));
}

$("share").onclick = () => attempt(async () => {
  await refreshPeople();
  $("share-dialog").showModal();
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
  await showList();
});
