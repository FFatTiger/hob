// Pure pi→Anthropic text helpers.
// Extracted so they can be tested without pulling in the full extension runtime.
//
// Hob patch: convertPiMessages (pi history → Anthropic API messages, used by the
// upstream session-file import path) is gone with that path. What remains is the
// text projection pi's prompt extraction shares with the digests.

export const PROVIDER_ID = "claude-bridge";

export function messageContentToText(
	content: string | Array<{ type: string; text?: string; data?: string; mimeType?: string }>,
): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts = [];
	let hasText = false;
	for (const block of content) {
		if (block.type === "text" && block.text) { parts.push(block.text); hasText = true; }
		else if (block.type !== "text" && block.type !== "image") { parts.push(`[${block.type}]`); }
	}
	return hasText ? parts.join("\n") : "";
}
