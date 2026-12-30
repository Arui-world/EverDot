import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider, fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { Harness, createRegistry } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";

// A fresh execution checkpoint per request. No prior projection may enter implicitly.
export async function localTurn(
  path: string,
  id: string,
  input: string,
  receive: (actual: string, historyBytes: number) => string,
  priorTurns = 0,
) {
  const storage = await openNodeSqliteStorage(path);
  let harness: Harness | undefined;
  try {
    const models = createModels(),
      faux = fauxProvider();
    models.setProvider(faux.provider);
    let accepted = false;
    faux.setResponses([
      ({ messages }) => {
        const message = messages.at(-1);
        if (accepted || messages.length !== priorTurns * 2 + 1 || message?.role !== "user")
          throw Error("unexpected history");
        const raw = message.content;
        const text =
          typeof raw === "string"
            ? raw
            : raw.length === 1 && raw[0]?.type === "text"
              ? raw[0].text
              : null;
        if (text !== input) throw Error("unexpected projection");
        accepted = true;
        const historyBytes = messages
          .slice(0, -1)
          .reduce((n, m) => n + Buffer.byteLength(JSON.stringify(m.content)), 0);
        return fauxAssistantMessage(receive(text, historyBytes));
      },
    ]);
    harness = await Harness.open(
      storage,
      {
        models,
        registry: createRegistry(),
        settings: { compaction: { enabled: false }, retry: { enabled: false } },
        onReport: () => {},
      },
      ctx,
    );
    const root = await harness.root(ctx, {
      agent: { model: { provider: "faux", modelId: "faux-1" } },
    });
    if (await storage.submissionByRequest(root.id, id, ctx)) throw Error("already submitted");
    const submission = await root.submit(
      { type: "input", requestId: id, content: input, whenBusy: "reject" },
      ctx,
    );
    const result = await submission.wait(ctx);
    if (!accepted || result.status !== "done" || result.requestId !== id || result.type !== "input")
      throw Error("incomplete turn");
    const item = (await storage.entry(root.id, result.answer, ctx))?.entry;
    const answer = item?.model?.[0];
    if (
      !item?.byTaskId ||
      answer?.role !== "assistant" ||
      answer.content.length !== 1 ||
      answer.content[0]?.type !== "text"
    )
      throw Error("missing answer");
    return { text: answer.content[0].text, submission: submission.id, task: item.byTaskId };
  } finally {
    if (harness) await harness.close(ctx);
    else await storage.close(ctx);
  }
}
