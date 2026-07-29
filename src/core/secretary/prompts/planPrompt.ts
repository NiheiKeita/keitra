/** Builds the prompt sent to the secretary session: persona + user request + a strict JSON-only reminder. */
export function buildPlanPrompt(secretarySkillBody: string, userRequest: string): string {
  return [
    secretarySkillBody,
    "",
    "---",
    "",
    "## ユーザーの依頼",
    "",
    userRequest,
    "",
    "上記の出力形式に厳密に従い、JSONオブジェクトのみを出力してください。",
  ].join("\n");
}

/** Reminder sent when the first response wasn't valid JSON. */
export const JSON_RETRY_PROMPT =
  "直前の応答は指定されたJSONスキーマとして解釈できませんでした。" +
  "説明文やMarkdownのコードフェンスを含めず、JSONオブジェクトのみを出力し直してください。";
