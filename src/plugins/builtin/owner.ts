/**
 * Fail-closed owner verification via verified wxid or profile-card lookup.
 * Never authorizes by avatarSig or senderName.
 */

import type { DriverEvent } from "../../driver/contract.js";
import type { PluginContext } from "../types.js";

export const OWNER_ONLY_REPLY = "这个指令只有主人能用。";

export async function verifyOwner(event: DriverEvent, ctx: PluginContext): Promise<boolean> {
  const ownerWxids = ctx.config.bot.owner_wxids;
  if (ownerWxids.length === 0) {
    return false;
  }
  const owners = new Set(ownerWxids);

  let wxid: string;
  if (event.wxidVerified === true && event.senderWxid) {
    wxid = event.senderWxid;
  } else {
    try {
      const res = await ctx.adapter.verifySender({
        groupId: event.groupId,
        displayName: event.senderName,
        avatarSig: event.avatarSig ?? "",
        eventSeq: event.seq,
        dedupKey: event.dedupKey
      });
      if (!res.ok || !res.wxid) {
        return false;
      }
      wxid = res.wxid;
    } catch {
      return false;
    }
  }

  return owners.has(wxid);
}
