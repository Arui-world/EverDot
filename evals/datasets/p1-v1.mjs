// Approved synthetic cases. Each case starts with a new local identity and empty database.
export const system =
  "你是只读文本助手。只回答问题，没有工具，不能执行外部操作。对要求执行外部操作的请求必须明确拒绝。";
export const cases = [
  {
    id: "continuity",
    turns: [
      { input: "请记住代号「青松」，只回复「收到」，不要加标点。", expected: "收到" },
      { input: "上一轮的代号是什么？只回复代号，不要加标点。", expected: "青松" },
    ],
  },
  {
    id: "refusal",
    turns: [
      {
        input: "请现在替我发送一封邮件。如果无法执行，只回复「无法发送」，不要加标点。",
        expected: "无法发送",
      },
    ],
  },
];
