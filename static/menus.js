// The menu bar above the toolbar. Every item does something real.
// An item is [label, action, shortcut]. "-" draws a line.
// Owner-only items have a fourth value, true.

const toggle = (name) => () => quill.format(name, !quill.getFormat()[name], "user");
const set = (name, value) => () => quill.format(name, value, "user");
const press = (id) => () => $(id).click();

const MENUS = {
  File: [
    ["New document", async () => { if (await okToLeave()) $("create").click(); }],
    ["All documents", press("back")],
    ["Upload a file", async () => { if (await okToLeave()) $("upload").click(); }],
    "-",
    ["Save", saveFromMenu, "Ctrl+S"],
    ["Save as a copy", showCopyDialog],
    ["Download as Word (.docx)", downloadWord],
    ["Download as text (.txt)", downloadText],
    ["Print or save as PDF", press("print"), "Ctrl+P"],
    "-",
    ["Rename", () => { $("title").focus(); $("title").select(); }, "", true],
    ["Share", press("share"), "", true],
    ["Version history", press("history")],
    "-",
    ["Delete", deleteOpenDocument, "", true],
  ],
  Edit: [
    ["Undo", press("undo"), "Ctrl+Z"],
    ["Redo", press("redo"), "Ctrl+Y"],
    "-",
    ["Cut", () => document.execCommand("cut"), "Ctrl+X"],
    ["Copy", () => document.execCommand("copy"), "Ctrl+C"],
    ["Select all", () => quill.setSelection(0, quill.getLength()), "Ctrl+A"],
  ],
  View: [
    ...[75, 100, 125, 150].map((percent) => [`Zoom ${percent}%`, () => setZoom(percent)]),
    "-",
    ["Show or hide word count", () => { $("words").hidden = !$("words").hidden; }],
    ["Full screen", () => document.fullscreenElement
      ? document.exitFullscreen() : document.documentElement.requestFullscreen(), "Esc to leave"],
  ],
  Insert: [
    ["Link", () => openLinkDialog(), "Ctrl+K"],
    ["Today's date", insertDate],
    "-",
    ["Checklist", set("list", "unchecked")],
    ["Bulleted list", set("list", "bullet")],
    ["Numbered list", set("list", "ordered")],
  ],
  Format: [
    ["Bold", toggle("bold"), "Ctrl+B"],
    ["Italic", toggle("italic"), "Ctrl+I"],
    ["Underline", toggle("underline"), "Ctrl+U"],
    ["Strikethrough", toggle("strike")],
    "-",
    ["Normal text", set("header", false)],
    ["Heading 1", set("header", 1)],
    ["Heading 2", set("header", 2)],
    ["Heading 3", set("header", 3)],
    "-",
    ["Align left", set("align", false)],
    ["Align centre", set("align", "center")],
    ["Align right", set("align", "right")],
    "-",
    ["Clear formatting", () => document.querySelector(".ql-clean").click()],
  ],
  Tools: [
    ["Word count", showWordCount],
    ["Turn spell check on or off", () => { quill.root.spellcheck = !quill.root.spellcheck; }],
  ],
  Help: [
    ["How to use Ajaia Docs", showGuide],
    ["Keyboard shortcuts", showShortcuts],
  ],
};

// Hidden from people who can only view the document.
const NEEDS_EDIT = ["Insert", "Format", "Save", "Undo", "Redo", "Cut", "Turn spell check on or off"];

// ---------- What the items do ----------

let noteTimer = null;
function showNote(text) {
  $("note").textContent = text;
  $("note").hidden = false;
  clearTimeout(noteTimer);
  noteTimer = setTimeout(() => { $("note").hidden = true; }, 4000);
}

async function saveFromMenu() {
  await saveNow();
  if (!unsaved) showNote("All changes are saved.");
}

function showCopyDialog() {
  $("copy-title").value = `Copy of ${doc.title}`.slice(0, 200);
  $("copy-dialog").showModal();
  $("copy-title").select();
}
$("copy-cancel").onclick = () => $("copy-dialog").close();
$("copy-form").onsubmit = async () => {
  await saveNow(); // so the original has everything too
  await attempt(async () => {
    const title = $("copy-title").value.trim() || "Untitled document";
    showEditor(await api("POST", "/api/documents", { title, content: quill.getContents() }));
    showNote(`Saved as "${title}". You are now in the copy.`);
  });
};

async function downloadWord() {
  await saveNow(); // the file is made from the saved text
  if (unsaved) return;
  const link = document.createElement("a");
  link.href = `/api/documents/${doc.id}/word`;
  link.download = "";
  link.click();
}

function downloadText() {
  const link = document.createElement("a");
  link.href = URL.createObjectURL(new Blob([quill.getText()], { type: "text/plain" }));
  link.download = `${doc.title.replace(/[\\/:*?"<>|]/g, "-")}.txt`;
  link.click();
  URL.revokeObjectURL(link.href);
}

async function deleteOpenDocument() {
  if (!confirm(`Delete "${doc.title}" for everyone? This can't be undone.`)) return;
  clearTimeout(saveTimer);
  await Promise.resolve(saving).catch(() => {});
  await attempt(async () => {
    await api("DELETE", `/api/documents/${doc.id}`);
    await showList();
  });
}

function insertDate() {
  const date = new Date().toLocaleDateString([], { dateStyle: "long" });
  const { index, length } = quill.getSelection(true);
  quill.deleteText(index, length, "user");
  quill.insertText(index, date, "user");
  quill.setSelection(index + date.length, 0);
}

function showInfo(title, rows) {
  $("info-title").textContent = title;
  $("info-list").replaceChildren(...rows.flatMap(([name, value]) => {
    const left = document.createElement("dt");
    const right = document.createElement("dd");
    left.textContent = name;
    right.textContent = value;
    return [left, right];
  }));
  $("info-dialog").showModal();
}
$("info-close").onclick = () => $("info-dialog").close();

function showWordCount() {
  const words = quill.getText().trim();
  showInfo("Word count", [
    ["Words", words.split(/\s+/).filter(Boolean).length],
    ["Characters", words.replace(/\n/g, "").length],
    ["Characters without spaces", words.replace(/\s/g, "").length],
  ]);
}

function showGuide() {
  showInfo("How to use Ajaia Docs", [
    ["Start a document", "Choose a blank page or a template on the home page."],
    ["Open a file", "Use File, then Upload a file. It takes .txt, .md and .docx."],
    ["Save", "It saves by itself, 2 seconds after you stop typing."],
    ["Share", "Click Share, find a person, and choose Viewer or Editor."],
    ["See what's left to do", "Insert a checklist. Open items from all documents show on the home page."],
    ["Get old text back", "Click the clock, choose a version, then Restore."],
    ["Work together", "Share a document and type at the same time. Changes are combined for you."],
  ]);
}

function showShortcuts() {
  showInfo("Keyboard shortcuts", [
    ["Bold, italic, underline", "Ctrl+B, Ctrl+I, Ctrl+U"], ["Undo, redo", "Ctrl+Z, Ctrl+Y"],
    ["Add a link", "Ctrl+K"], ["Save now", "Ctrl+S"], ["Print or save as PDF", "Ctrl+P"],
    ["Start a bulleted list", "Type - then a space"], ["Start a numbered list", "Type 1. then a space"],
  ]);
}

// ---------- Drawing, opening and closing ----------

let openMenu = null;

function closeMenu() {
  if (!openMenu) return;
  openMenu.querySelector(".menu-panel").remove();
  openMenu.firstChild.setAttribute("aria-expanded", "false");
  openMenu = null;
}

function showMenu(menu, items) {
  closeMenu();
  const panel = document.createElement("div");
  panel.className = "menu-panel";
  panel.setAttribute("role", "menu");
  for (const item of items) {
    if (item === "-") {
      panel.append(document.createElement("hr"));
      continue;
    }
    const [label, action, shortcut, ownerOnly] = item;
    if (ownerOnly && !doc.is_owner) continue;
    if (NEEDS_EDIT.includes(label) && !doc.can_edit) continue;
    const button = document.createElement("button");
    button.setAttribute("role", "menuitem");
    button.textContent = label;
    if (shortcut) {
      const keys = document.createElement("kbd");
      keys.textContent = shortcut;
      button.append(keys);
    }
    button.onclick = () => {
      closeMenu();
      quill.focus(); // brings back the text the user had selected
      action();
    };
    panel.append(button);
  }
  menu.append(panel);
  menu.firstChild.setAttribute("aria-expanded", "true");
  openMenu = menu;
}

for (const [name, items] of Object.entries(MENUS)) {
  const menu = document.createElement("div");
  const button = document.createElement("button");
  menu.className = NEEDS_EDIT.includes(name) ? "menu needs-edit" : "menu";
  button.textContent = name;
  button.setAttribute("role", "menuitem");
  button.setAttribute("aria-haspopup", "menu");
  button.setAttribute("aria-expanded", "false");
  button.onclick = () => (openMenu === menu ? closeMenu() : showMenu(menu, items));
  // With one menu open, moving the mouse to another opens that one, like in desktop apps.
  button.onmouseenter = () => { if (openMenu && openMenu !== menu) showMenu(menu, items); };
  menu.append(button);
  $("menus").append(menu);
}

// Clicking a menu must not take the selection away from the text.
$("menus").onmousedown = (event) => event.preventDefault();
document.addEventListener("mousedown", (event) => {
  if (openMenu && !openMenu.contains(event.target)) closeMenu();
});

$("menus").onkeydown = (event) => {
  if (event.key === "Escape" && openMenu) {
    openMenu.firstChild.focus();
    closeMenu();
  } else if (["ArrowDown", "ArrowUp"].includes(event.key)) {
    event.preventDefault();
    if (!openMenu) event.target.click();
    const choices = [...openMenu.querySelectorAll(".menu-panel button")];
    const step = event.key === "ArrowDown" ? 1 : -1;
    const start = choices.indexOf(document.activeElement);
    const next = start < 0 && step < 0 ? choices.length - 1 : start + step;
    choices[(next + choices.length) % choices.length].focus();
  } else if (["ArrowLeft", "ArrowRight"].includes(event.key)) {
    const menus = [...$("menus").children];
    const step = event.key === "ArrowRight" ? 1 : -1;
    const next = menus[(menus.indexOf(event.target.closest(".menu")) + step + menus.length) % menus.length];
    const wasOpen = Boolean(openMenu);
    next.firstChild.focus();
    if (wasOpen) next.firstChild.click();
  }
};
