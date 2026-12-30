// Short way to get an element by its id.
const $ = (id) => document.getElementById(id);

let me = null;        // the logged-in user
let doc = null;       // the open document
let documents = [];   // everything on the home page
let tasks = [];       // unticked checklist items from all documents
let unsaved = false;  // true when there are edits that are not saved
let saving = null;    // the save that is on its way, if there is one
let saveTimer = null; // counts down to the next autosave
let conflict = false; // true while the user still has to choose a version
let keepPrevious = false; // true when the next save replaces text that must stay in the history
let latestVersion = null; // the version someone else saved, during a conflict

// Teach Quill our fonts, sizes and link rules. schemas.py has the same lists for the server.
const SIZES = ["8pt", "9pt", "10pt", "", "12pt", "14pt", "18pt", "24pt", "30pt", "36pt"]; // "" is 11, the default
const Font = Quill.import("attributors/style/font");
const Size = Quill.import("attributors/style/size");
const Link = Quill.import("formats/link");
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
  modules: { toolbar: { container: "#toolbar", handlers: { link: () => openLinkDialog() } } },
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
  if (unsaved && !conflict) await attempt(save);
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
  if (!(await okToLeave())) return;
  await attempt(async () => {
    await api("POST", "/api/logout");
    setAddress("");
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
    access.textContent = !entry.is_owner ? "You can edit"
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
  $("logout").textContent = initial(me.name);
  $("logout").title = `${me.name} (${me.email}). Click to sign out.`;
  $("logout").setAttribute("aria-label", `Signed in as ${me.name}. Sign out`);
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
  conflict = false;
  keepPrevious = false;
  clearTimeout(saveTimer);
  $("title").value = doc.title;
  $("title").readOnly = !doc.is_owner;
  $("share").hidden = !doc.is_owner;
  drawSharedAvatars();
  $("owner-note").textContent = doc.is_owner
    ? "" : `Shared by ${doc.owner_name} · you can edit`;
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
    const saved = await api("PUT", `/api/documents/${doc.id}`, {
      content: sent, base_version: doc.version, keep_previous: keepPrevious,
    });
    doc.version = saved.version;
    keepPrevious = false;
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
  keepPrevious = true;         // their version stays in the history
  attempt(save);
};

$("conflict-cancel").onclick = () => $("conflict-dialog").close();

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

// Restoring is a normal save of the old text, so the "someone else saved" check still protects it.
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

function makeAvatar(name) {
  const avatar = document.createElement("span");
  avatar.className = "avatar";
  avatar.textContent = initial(name);
  // The same person always gets the same colour.
  avatar.style.background = ["#3454d1", "#a83279", "#1d7a5f", "#b3541e", "#6a3fb5"][name.charCodeAt(0) % 5];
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

function drawSharedAvatars() {
  $("shared-avatars").replaceChildren(...doc.shared_with.map(makeAvatar));
  $("shared-avatars").title = doc.shared_with.length ? `Shared with ${doc.shared_with.join(", ")}` : "";
}

async function refreshPeople() {
  const shared = await api("GET", `/api/documents/${doc.id}/shares`);
  sharedIds = shared.map((person) => person.id);
  doc.shared_with = shared.map((person) => person.name);
  drawSharedAvatars();
  $("people").replaceChildren(
    personRow(me, [label("Owner")]),
    ...shared.map((person) => personRow(person, [
      label("Editor"),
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
    actionButton("Add", `Add ${person.name}`, () => addPerson(person)),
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

async function addPerson(person) {
  await api("POST", `/api/documents/${doc.id}/shares`, { user_id: person.id });
  $("share-search").value = "";
  await refreshPeople();
  showShareMessage(`${person.name} can now read and edit this document.`);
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
