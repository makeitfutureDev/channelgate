// Native Slack file explorer for a channel's effective working directory.
//
// The UI is built from Block Kit modal views here; every filesystem operation and the confinement
// rules (path containment, no-follow opens, protected names, mounts, the "may write" rule) live
// in the gateway core, src/gateway/channel-files.ts, which every chat system's explorer and the
// browser doors share. This module re-exports that core so Slack's own callers keep one import.
import path from "node:path";
import {
  formatFileSize, listVisibleDirectory, normalizeRelativePath, parentRelative, readEditableFile, readFilePreview,
  MAX_EDIT_CHARS, MAX_NEW_FILE_CHARS, MAX_NEW_FOLDER_CHARS, MAX_SHARED_FILE_BYTES, PREVIEW_BYTES,
} from "../gateway/channel-files.ts";

export * from "../gateway/channel-files.ts";

export const FILES_ACTION_ID = "cg_channel_files";
export const FILES_UP_ACTION_ID = "cg_channel_files_up";
export const FILES_ROOT_ACTION_ID = "cg_channel_files_root";
export const FILES_PREVIOUS_ACTION_ID = "cg_channel_files_previous";
export const FILES_NEXT_ACTION_ID = "cg_channel_files_next";
export const FILES_BACK_ACTION_ID = "cg_channel_files_back";
export const FILES_SHARE_ACTION_ID = "cg_channel_files_share";
export const FILES_SEND_DM_ACTION_ID = "cg_channel_files_send_dm";
export const FILES_DOWNLOAD_ACTION_ID = "cg_channel_files_download";
export const FILES_EDIT_ACTION_ID = "cg_channel_files_edit";
export const FILES_BROWSER_EDIT_ACTION_ID = "cg_channel_files_browser_edit";
export const FILES_BROWSER_UPLOAD_ACTION_ID = "cg_channel_files_browser_upload";
export const FILES_NEW_FILE_ACTION_ID = "cg_channel_files_new_file";
export const FILES_NEW_FOLDER_ACTION_ID = "cg_channel_files_new_folder";
export const FILES_NEW_FILE_NAME_BLOCK_ID = "new_file_name";
export const FILES_NEW_FILE_NAME_INPUT_ACTION_ID = "cg_channel_files_new_file_name_value";
export const FILES_NEW_FILE_CONTENT_BLOCK_ID = "new_file_content";
export const FILES_NEW_FILE_CONTENT_INPUT_ACTION_ID = "cg_channel_files_new_file_content_value";
export const FILES_NEW_FOLDER_BLOCK_ID = "new_folder_name";
export const FILES_NEW_FOLDER_INPUT_ACTION_ID = "cg_channel_files_new_folder_value";
// Entry rows need per-view-unique action ids (Slack rejects a modal when ANY two controls reuse an
// action_id, even across separate blocks). Bolt accepts a RegExp constraint, so one handler can
// receive the stable controls above plus `cg_channel_files_entry_<page>_<row>` ids.
export const FILES_ACTION_PATTERN = /^cg_channel_files(?:$|_)/;
export const FILES_SHORTCUT_ID = "cg_browse_channel_files";

function metadata(state) {
  return JSON.stringify({
    c: String(state.channelId || ""),
    s: String(state.slug || ""),
    t: String(state.threadTs || ""),
    u: String(state.ownerId || ""),
    p: String(state.relative || ""),
    g: Math.max(0, Number(state.page) || 0),
    ...(state.editRelative ? { e: String(state.editRelative), h: String(state.editHash || "") } : {}),
  });
}

export function parseExplorerMetadata(raw) {
  let value;
  try {
    value = JSON.parse(String(raw || ""));
  } catch {
    throw new Error("This file explorer expired. Open it again with the 📂 button on a reply.");
  }
  if (!value || typeof value !== "object" || !value.c || !value.s || !value.u) {
    throw new Error("This file explorer expired. Open it again with the 📂 button on a reply.");
  }
  const state = {
    channelId: String(value.c),
    slug: String(value.s),
    threadTs: String(value.t || ""),
    ownerId: String(value.u),
    relative: normalizeRelativePath(value.p || ""),
    page: Math.max(0, Number(value.g) || 0),
  };
  if (value.e) state.editRelative = normalizeRelativePath(value.e);
  if (/^[a-f0-9]{64}$/i.test(String(value.h || ""))) state.editHash = String(value.h).toLowerCase();
  return state;
}

export function actionValue(op, extra = {}) {
  return JSON.stringify({ o: op, ...extra });
}

export function parseActionValue(raw) {
  try {
    const value = JSON.parse(String(raw || ""));
    return value && typeof value === "object" ? value : {};
  } catch {
    return {};
  }
}

function plain(text) {
  return { type: "plain_text", text: String(text).slice(0, 3000), emoji: true };
}

function displayPath(relative) {
  return relative ? `/${relative}` : "/";
}

function explorerTitle(channelName) {
  const value = String(channelName || "Channel files");
  const characters = Array.from(value);
  return characters.length <= 24 ? value : `${characters.slice(0, 23).join("")}…`;
}

export function buildFilesLoadingView(state, { channelName = "" } = {}) {
  return {
    type: "modal",
    callback_id: "cg_channel_files_modal",
    private_metadata: metadata(state),
    title: plain(explorerTitle(channelName)),
    close: plain("Close"),
    blocks: [{ type: "section", text: plain("📂 Loading channel files…") }],
  };
}

export async function buildFilesView(root, state, { channelName = "", notice = "", canUpload = false, browserUploadUrl = "" } = {}) {
  const listing = await listVisibleDirectory(root, state.relative, { page: state.page });
  const current = { ...state, relative: listing.relative, page: listing.page };
  const blocks = [
    { type: "context", elements: [plain(listing.absolutePath)] },
  ];
  if (notice) blocks.push({ type: "context", elements: [plain(notice)] });
  if (listing.readOnly) {
    blocks.push({ type: "context", elements: [plain(listing.readOnlyMount ? "This additional folder is mounted read-only." : "Protected/internal files are browseable but read-only here.")] });
  }
  if (canUpload && !listing.readOnly) {
    blocks.push({
      type: "actions",
      elements: [
        ...(browserUploadUrl
          ? [{
              type: "button",
              style: "primary",
              action_id: FILES_BROWSER_UPLOAD_ACTION_ID,
              text: plain("Upload files / folder"),
              url: String(browserUploadUrl),
              value: actionValue("browser_upload"),
            }]
          : []),
        {
          type: "button",
          action_id: FILES_NEW_FILE_ACTION_ID,
          text: plain("New file"),
          value: actionValue("new_file"),
        },
        {
          type: "button",
          action_id: FILES_NEW_FOLDER_ACTION_ID,
          text: plain("New folder"),
          value: actionValue("new_folder"),
        },
      ],
    });
  }
  if (listing.relative) {
    const parent = parentRelative(listing.relative);
    blocks.push({
      type: "actions",
      elements: [
        { type: "button", action_id: FILES_UP_ACTION_ID, text: plain("↑ Up"), value: actionValue("directory", { p: parent }) },
        { type: "button", action_id: FILES_ROOT_ACTION_ID, text: plain("⌂ Root"), value: actionValue("directory", { p: "" }) },
      ],
    });
  }
  for (const [index, entry] of listing.entries.entries()) {
    const isDir = entry.type === "directory";
    const mountLabel = entry.mount ? ` · mounted ${entry.mount.path}${entry.mount.mode === "ro" ? " · read-only" : ""}` : "";
    const suffix = entry.accessible === false
      ? `${entry.symlink ? " · link" : ""}${mountLabel} · unavailable`
      : entry.mount
      ? mountLabel
      : isDir
      ? `${entry.symlink ? " · link" : ""}`
      : ` · ${formatFileSize(entry.size)}${entry.shareable ? "" : " · too large to share"}${entry.symlink ? " · link" : ""}`;
    blocks.push({
      type: "section",
      text: plain(`${entry.mount ? "🗂️" : isDir ? "📁" : entry.type === "file" ? "📄" : "🔗"} ${entry.name}${suffix}`),
      ...(entry.accessible === false ? {} : {
        accessory: {
          type: "button",
          action_id: `${FILES_ACTION_ID}_entry_${listing.page}_${index}`,
          text: plain(isDir ? "Open" : "Preview"),
          value: actionValue(isDir ? "directory" : "preview", { p: entry.relative }),
        },
      }),
    });
  }
  if (!listing.entries.length) blocks.push({ type: "section", text: plain("This folder is empty.") });
  if (listing.totalPages > 1) {
    const elements = [];
    if (listing.page > 0) elements.push({ type: "button", action_id: FILES_PREVIOUS_ACTION_ID, text: plain("← Previous"), value: actionValue("page", { g: listing.page - 1 }) });
    if (listing.page + 1 < listing.totalPages) elements.push({ type: "button", action_id: FILES_NEXT_ACTION_ID, text: plain("Next →"), value: actionValue("page", { g: listing.page + 1 }) });
    blocks.push({ type: "actions", elements });
  }
  blocks.push({
    type: "context",
    elements: [plain(`${listing.total} item${listing.total === 1 ? "" : "s"} · page ${listing.page + 1}/${listing.totalPages}${listing.inaccessibleCount ? ` · ${listing.inaccessibleCount} unavailable item${listing.inaccessibleCount === 1 ? "" : "s"} shown without open controls` : ""}`)],
  });
  return {
    type: "modal",
    callback_id: "cg_channel_files_modal",
    private_metadata: metadata(current),
    title: plain(explorerTitle(channelName)),
    close: plain("Close"),
    blocks,
  };
}

export function buildNewFolderView(state) {
  return {
    type: "modal",
    callback_id: "cg_channel_files_new_folder_modal",
    private_metadata: metadata(state),
    title: plain("Create folder"),
    submit: plain("Create"),
    close: plain("Cancel"),
    blocks: [
      { type: "section", text: plain(`Create inside ${displayPath(state.relative || "")}`) },
      {
        type: "input",
        block_id: FILES_NEW_FOLDER_BLOCK_ID,
        label: plain("Folder name"),
        element: {
          type: "plain_text_input",
          action_id: FILES_NEW_FOLDER_INPUT_ACTION_ID,
          max_length: MAX_NEW_FOLDER_CHARS,
          placeholder: plain("New folder"),
        },
      },
      { type: "context", elements: [plain("Creates one folder here. Existing items are never replaced.")] },
    ],
  };
}

export function buildNewFileView(state) {
  return {
    type: "modal",
    callback_id: "cg_channel_files_new_file_modal",
    private_metadata: metadata(state),
    title: plain("Create file"),
    submit: plain("Create"),
    close: plain("Cancel"),
    blocks: [
      { type: "section", text: plain(`Create inside ${displayPath(state.relative || "")}`) },
      {
        type: "input",
        block_id: FILES_NEW_FILE_NAME_BLOCK_ID,
        label: plain("File name"),
        element: {
          type: "plain_text_input",
          action_id: FILES_NEW_FILE_NAME_INPUT_ACTION_ID,
          max_length: MAX_NEW_FILE_CHARS,
          placeholder: plain("config.json"),
          focus_on_load: true,
        },
      },
      {
        type: "input",
        block_id: FILES_NEW_FILE_CONTENT_BLOCK_ID,
        label: plain("Initial contents"),
        optional: true,
        element: {
          type: "plain_text_input",
          action_id: FILES_NEW_FILE_CONTENT_INPUT_ACTION_ID,
          multiline: true,
          max_length: MAX_EDIT_CHARS,
        },
      },
      { type: "context", elements: [plain("Creates one UTF-8 text file here. Existing items are never replaced.")] },
    ],
  };
}

function safeCodeBlock(text) {
  // A literal triple-backtick would terminate the preview block; use a visually similar mark.
  return String(text || "").replaceAll("```", "ˋˋˋ").slice(0, PREVIEW_BYTES);
}

export async function buildFilePreviewView(root, state, relative, { notice = "", canEdit = false, createDownloadUrl = null, createEditUrl = null, browserEditLimits = null } = {}) {
  const file = await readFilePreview(root, relative);
  const parent = path.posix.dirname(file.relative);
  const parentRelative = parent === "." ? "" : parent;
  const name = path.posix.basename(file.relative);
  const blocks = [
    { type: "section", text: plain(`📄 ${name}\n${displayPath(file.relative)} · ${formatFileSize(file.stat.size)}`) },
  ];
  if (notice) blocks.push({ type: "context", elements: [plain(notice)] });
  if (file.binary) {
    blocks.push({ type: "section", text: plain("Binary file — preview isn't available. You can share it into Slack below.") });
  } else {
    const body = safeCodeBlock(file.text) || "(empty file)";
    blocks.push({
      type: "section",
      text: {
        type: "mrkdwn",
        text: `\`\`\`\n${body}\n\`\`\`${file.truncated ? `\n_Preview shows the first ${PREVIEW_BYTES.toLocaleString()} bytes; the file itself is complete._` : ""}`,
      },
    });
  }
  const elements = [
    { type: "button", action_id: FILES_BACK_ACTION_ID, text: plain("← Back"), value: actionValue("directory", { p: parentRelative }) },
  ];
  let downloadUrl = "";
  if (typeof createDownloadUrl === "function") {
    try {
      downloadUrl = String(await createDownloadUrl({ relative: file.relative })) || "";
    } catch {
      downloadUrl = "";
    }
  }
  if (downloadUrl) {
    elements.push({
      type: "button",
      action_id: FILES_DOWNLOAD_ACTION_ID,
      text: plain("Download"),
      value: actionValue("browser_download", { p: file.relative }),
      url: downloadUrl,
    });
  }
  if (file.shareable) {
    elements.push({
      type: "button",
      style: "primary",
      action_id: FILES_SHARE_ACTION_ID,
      text: plain(state.threadTs ? "Share in thread" : "Share in channel"),
      value: actionValue("share", { p: file.relative }),
      confirm: {
        title: plain("Share this file?"),
        text: plain(`Slack will receive a copy of ${name}.`),
        confirm: plain("Share"),
        deny: plain("Cancel"),
      },
    });
    elements.push({
      type: "button",
      action_id: FILES_SEND_DM_ACTION_ID,
      text: plain("Send to me"),
      value: actionValue("send_dm", { p: file.relative }),
      confirm: {
        title: plain("Send a private copy?"),
        text: plain(`The bot will upload the complete ${name} file into your Slack DM.`),
        confirm: plain("Send"),
        deny: plain("Cancel"),
      },
    });
  }
  let browserEditUrl = "";
  if (canEdit && !file.binary && typeof createEditUrl === "function") {
    try {
      const editableFile = await readEditableFile(root, file.relative, browserEditLimits || {});
      browserEditUrl = String(await createEditUrl({ relative: editableFile.relative, expectedHash: editableFile.hash })) || "";
    } catch {
      browserEditUrl = "";
    }
  }
  if (browserEditUrl) {
    elements.push({
      type: "button",
      action_id: FILES_BROWSER_EDIT_ACTION_ID,
      text: plain("Edit in browser"),
      value: actionValue("browser_edit", { p: file.relative }),
      url: browserEditUrl,
    });
  }
  if (canEdit && !file.binary) {
    try {
      await readEditableFile(root, file.relative);
      elements.push({
        type: "button",
        action_id: FILES_EDIT_ACTION_ID,
        text: plain("Edit"),
        value: actionValue("edit", { p: file.relative }),
      });
    } catch {
      // The Slack editor is intentionally absent for ineligible extension/encoding/size.
    }
  }
  blocks.push({ type: "actions", elements });
  if (!file.shareable) blocks.push({ type: "context", elements: [plain(`Files larger than ${formatFileSize(MAX_SHARED_FILE_BYTES)} can't be shared from this explorer.`)] });
  return {
    type: "modal",
    callback_id: "cg_channel_files_modal",
    private_metadata: metadata({ ...state, relative: parentRelative, page: 0 }),
    title: plain("File preview"),
    close: plain("Close"),
    blocks,
  };
}

export async function buildFileEditView(root, state, relative) {
  const file = await readEditableFile(root, relative);
  const name = path.posix.basename(file.relative);
  return {
    type: "modal",
    callback_id: "cg_channel_files_edit_modal",
    private_metadata: metadata({ ...state, editRelative: file.relative, editHash: file.hash }),
    title: plain("Edit channel file"),
    submit: plain("Save"),
    close: plain("Cancel"),
    blocks: [
      { type: "section", text: plain(`✏️ ${name} · ${file.text.length.toLocaleString()}/${MAX_EDIT_CHARS.toLocaleString()} characters`) },
      {
        type: "input",
        block_id: "file_content",
        label: plain("Contents"),
        optional: true,
        element: {
          type: "plain_text_input",
          action_id: "value",
          multiline: true,
          ...(file.text ? { initial_value: file.text } : {}),
          max_length: MAX_EDIT_CHARS,
          focus_on_load: true,
        },
      },
      { type: "context", elements: [plain("Save is refused if the file changed after this editor opened.")] },
    ],
  };
}
