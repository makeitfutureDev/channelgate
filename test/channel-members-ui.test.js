import test from "node:test";
import assert from "node:assert/strict";
import {
  channelGuestAcceptedIds,
  channelGuestItems,
  channelGuestSavePatch,
  loadChannelGuestRoster,
} from "../public/admin-state.js";

// The rows the page paints: the roster the page loads (loadChannelGuestRoster), its items.
const loadChannelGuestOptions = async (request, channelId, listedIds = []) => (await loadChannelGuestRoster(request, channelId, listedIds)).items;

test("guest options load only from the selected channel's encoded member endpoint", async () => {
  const paths = [];
  const request = async (path) => {
    paths.push(path);
    return {
      members: [
        { id: "U_INTERNAL", name: "Internal Person", isExternal: false, approved: true, admin: true },
        { id: "U_EXTERNAL", name: "External Person", isExternal: true, approved: false, admin: false },
      ],
    };
  };

  assert.deepEqual(await loadChannelGuestOptions(request, "C/SELECTED"), [
    // An admin or approved user can be named; a person who is not an approved user cannot.
    { value: "U_INTERNAL", label: "Internal Person (U_INTERNAL) · admin", locked: false },
    { value: "U_EXTERNAL", label: "External Person (U_EXTERNAL) · not an approved user (an admin approves users first) · external", locked: true },
  ]);
  assert.deepEqual(paths, ["/api/channels/C%2FSELECTED/members"]);
});

test("a listed person who is not an approved user can be unticked, and not ticked again", async () => {
  const members = [
    { id: "U_MEMBER", name: "Member", approved: true },
    { id: "U_FORMER_GUEST", name: "Former Guest", approved: false, admin: false },
    { id: "U_STRANGER", name: "Stranger", approved: false, admin: false },
    { id: "G_GROUP", name: "A group", selectable: false, note: "a group cannot be named" },
  ];
  const request = async () => ({ members });
  // Named before the rule: shown ticked (by the saved list) and NOT locked, so it can be removed.
  assert.deepEqual(await loadChannelGuestOptions(request, "C_LOCKED", ["U_FORMER_GUEST", "G_GROUP"]), [
    { value: "U_MEMBER", label: "Member (U_MEMBER) · approved", locked: false },
    { value: "U_FORMER_GUEST", label: "Former Guest (U_FORMER_GUEST) · listed, not admitted until an admin approves them as a user (untick to remove)", locked: false },
    { value: "U_STRANGER", label: "Stranger (U_STRANGER) · not an approved user (an admin approves users first)", locked: true },
    { value: "G_GROUP", label: "A group (G_GROUP) · a group cannot be named", locked: true },
  ]);
  // After a save that removed them, the repaint locks the row again: nobody is newly named who is
  // not an approved user.
  const repainted = channelGuestItems(members, ["U_MEMBER"]);
  assert.deepEqual(repainted.map((item) => item.locked), [false, true, true, true]);
  assert.match(repainted[1].label, /not an approved user \(an admin approves users first\)/);
});

test("guest options reject malformed roster payloads instead of falling back to org users", async () => {
  await assert.rejects(
    loadChannelGuestOptions(async () => ({ members: null }), "C_SELECTED"),
    /valid member roster/i,
  );
});

test("channel save omits guest grants until the live roster loaded successfully", () => {
  assert.deepEqual(channelGuestSavePatch(false, ["U_EXISTING"], true), {});
  assert.deepEqual(channelGuestSavePatch(true, ["U_EXTERNAL", "U_EXTERNAL", "U_INTERNAL"], true), {
    allowedUsers: ["U_EXTERNAL", "U_INTERNAL"],
  });
});

test("an unchanged successful guest roster cannot replace saved grants on unrelated saves", () => {
  assert.deepEqual(channelGuestSavePatch(true, ["U_VISIBLE"]), {});
  assert.deepEqual(channelGuestSavePatch(true, []), {});
  assert.deepEqual(channelGuestSavePatch(true, [], true), { allowedUsers: [] }, "explicit removal remains a validated replacement");
});

test("successful saves expose the server-accepted guest IDs for checklist repainting", () => {
  assert.equal(channelGuestAcceptedIds(false, ["U_MEMBER"]), null);
  assert.deepEqual(
    channelGuestAcceptedIds(true, ["U_MEMBER", "U_MEMBER", "U_EXTERNAL"]),
    ["U_MEMBER", "U_EXTERNAL"],
  );
});
