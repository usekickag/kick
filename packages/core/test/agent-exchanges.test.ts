import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { settleAgentExchanges, startDelegation, startExchange } from "../src/agent-exchanges.ts";
import { claimRun, createTeamAgent, setRunState, snapshot, submit } from "../src/chat.ts";
import { Db } from "../src/database.ts";
import { saveMemory } from "../src/knowledge.ts";
import type { ModelDriver } from "../src/model.ts";
import { addToProject, createProject, projectMembers, setOrchestrator } from "../src/projects.ts";
import { Runner } from "../src/runner.ts";
import { definitions, VirtualClient } from "../src/tools.ts";

test("project peers exchange a reply without sharing their chat history or memory context", async () => {
  const db = new Db(":memory:");
  const project = createProject(db, "Release");
  const lead = createTeamAgent(db, "Research", project.id);
  const reviewer = createTeamAgent(db, "Reviewer", project.id);
  saveMemory(db, "Research's private preference", { agentId: lead.id });
  saveMemory(db, "Reviewer's private preference", { agentId: reviewer.id });
  const sender = submit(db, lead.chat_id, {
    id: "request",
    text: "Ask the Reviewer to check the figure.",
    mode: "steer",
  });
  const calls: Parameters<ModelDriver>[0][] = [];
  const model: ModelDriver = async (input) => {
    calls.push(input);
    if (input.system.includes('"Reviewer"')) {
      return { text: "The figure is correct.", calls: [], messages: [] };
    }
    if (input.messages.some((item) => item.role === "tool")) {
      return { text: "The Reviewer confirmed the figure.", calls: [], messages: [] };
    }
    const call = {
      toolCallId: "consult",
      toolName: "ask_agent",
      input: { agentId: reviewer.id, question: "Please check the figure." },
    };
    return { text: "", calls: [call], messages: [{ role: "assistant", content: [{ ...call, type: "tool-call" }] }] };
  };
  const virtual = new (class extends VirtualClient {
    override async request() {
      return Response.json({ ok: true });
    }
  })("http://unused", "");
  const runner = new Runner(db, model, virtual);
  for (let attempt = 0; attempt < 100; attempt++) {
    runner.tick();
    if (runner.active.size === 0) break;
    await sleep(20);
  }
  assert.equal(runner.active.size, 0);
  assert.equal(calls.length, 3);
  assert.match(calls[0].system, /Research's private preference/);
  assert.doesNotMatch(calls[0].system, /Reviewer's private preference/);
  assert.equal("ask_agent" in calls[0].tools, true);
  assert.match(calls[1].system, /Reviewer's private preference/);
  assert.doesNotMatch(calls[1].system, /Research's private preference/);
  assert.equal("direct_shell" in calls[1].tools, false);
  const incoming = JSON.stringify(calls[1].messages);
  assert.match(incoming, /Please check the figure/);
  assert.doesNotMatch(incoming, /Ask the Reviewer to check the figure/);
  assert.match(JSON.stringify(calls[2].messages.at(-1)), /The figure is correct/);

  const exchange = db.get<{ status: string; answer: string; sender_run_id: string }>("SELECT * FROM agent_exchanges")!;
  assert.equal(exchange.status, "replied");
  assert.equal(exchange.answer, "The figure is correct.");
  assert.equal(exchange.sender_run_id, sender.runId);
  const review = snapshot(db, reviewer.chat_id).messages as { author_agent_id: string; text: string }[];
  assert.equal(review[0].author_agent_id, lead.id);
  assert.equal(review[1].author_agent_id, reviewer.id);
  assert.equal(review[1].text, "The figure is correct.");
  assert.equal(db.all("SELECT id FROM conversations").length, 3);
  assert.equal(db.all("SELECT id FROM events WHERE type = 'agent.reply'").length, 2);
  db.raw.close();
});

test("agent exchanges reject other projects, deduplicate calls, and break wait cycles", () => {
  const db = new Db(":memory:");
  const project = createProject(db, "Release");
  const other = createProject(db, "Personal research");
  const first = createTeamAgent(db, "First", project.id);
  const second = createTeamAgent(db, "Second", project.id);
  const third = createTeamAgent(db, "Third", other.id);
  addToProject(db, project.id, first.id);
  assert.throws(() => addToProject(db, other.id, first.id), /another project/);
  assert.equal(projectMembers(db, project.id).length, 2);

  submit(db, first.chat_id, { id: "first-run", text: "First task", mode: "steer" });
  const firstRun = claimRun(db)!;
  submit(db, second.chat_id, { id: "second-run", text: "Second task", mode: "steer" });
  const secondRun = claimRun(db)!;
  assert.throws(
    () => startExchange(db, firstRun, "cross", third.id, "Tell me about the other project"),
    /same project/,
  );
  const exchange = startExchange(db, firstRun, "call", second.id, "Check the plan");
  const duplicate = startExchange(db, firstRun, "call", second.id, "Check the plan");
  assert.equal(exchange.recipient_run_id, duplicate.recipient_run_id);
  assert.throws(
    () => startExchange(db, secondRun, "cycle", first.id, "Wait for my own dependency"),
    /wait on each other/,
  );
  setRunState(db, firstRun, "stopped");
  settleAgentExchanges(db);
  assert.equal(db.get<{ status: string }>("SELECT status FROM agent_exchanges")?.status, "canceled");
  assert.equal(
    db.get<{ status: string }>("SELECT status FROM runs WHERE id = ?", exchange.recipient_run_id)?.status,
    "stopped",
  );
  db.raw.close();
});

for (const synthesize of [true, false])
  test(
    synthesize
      ? "the assigned orchestrator delegates parallel tasks and summarizes the returned results"
      : "the orchestrator returns agent replies when the summary model fails",
    async () => {
      const db = new Db(":memory:");
      const project = createProject(db, "Launch");
      const lead = createTeamAgent(db, "Coordinator", project.id);
      const researcher = createTeamAgent(db, "Researcher", project.id);
      const reviewer = createTeamAgent(db, "Reviewer", project.id);
      setOrchestrator(db, project.id, lead.id);
      submit(db, lead.chat_id, { id: "launch-task", text: "Check the launch plan with the team.", mode: "steer" });
      let runningPeers = 0;
      let peakPeers = 0;
      const model: ModelDriver = async ({ system, messages, tools, signal }) => {
        if (system.includes('"Coordinator"')) {
          assert.equal("delegate_tasks" in tools, true);
          if (messages.some((item) => item.role === "tool")) {
            const results = JSON.stringify(messages.at(-1));
            assert.match(results, /Sources checked/);
            assert.match(results, /Risks reviewed/);
            if (!synthesize) throw new Error("Summary service unavailable");
            return { text: "Research checked the sources, and Review assessed the risks.", calls: [], messages: [] };
          }
          const call = {
            toolCallId: "delegate-launch",
            toolName: "delegate_tasks",
            input: {
              assignments: [
                { agentId: researcher.id, task: "Check the sources." },
                { agentId: reviewer.id, task: "Review the risks." },
              ],
            },
          };
          return {
            text: "",
            calls: [call],
            messages: [{ role: "assistant", content: [{ ...call, type: "tool-call" }] }],
          };
        }

        assert.equal("delegate_tasks" in tools, false);
        assert.match(JSON.stringify(messages), /Delegated task from the project orchestrator/);
        runningPeers++;
        peakPeers = Math.max(peakPeers, runningPeers);
        try {
          await sleep(50, undefined, { signal });
        } finally {
          runningPeers--;
        }
        return {
          text: system.includes('"Researcher"') ? "Sources checked." : "Risks reviewed.",
          calls: [],
          messages: [],
        };
      };
      const virtual = new (class extends VirtualClient {
        override async request() {
          return Response.json({ ok: true });
        }
      })("http://unused", "");
      const runner = new Runner(db, model, virtual);
      for (let attempt = 0; attempt < 120; attempt++) {
        runner.tick();
        if (runner.active.size === 0) break;
        await sleep(20);
      }
      assert.equal(runner.active.size, 0);
      assert.equal(peakPeers, 2);
      assert.equal(db.all("SELECT id FROM agent_exchanges WHERE status = 'replied'").length, 2);
      const chat = snapshot(db, lead.chat_id).messages as { text: string }[];
      assert.equal(
        chat.at(-1)?.text,
        synthesize
          ? "Research checked the sources, and Review assessed the risks."
          : "Project replies\n\nResearcher\nSources checked.\n\nReviewer\nRisks reviewed.",
      );
      assert.equal(db.all("SELECT id FROM conversations").length, 4);
      db.raw.close();
    },
  );

test("delegation checks the active assignment and rejects a mixed-project batch atomically", () => {
  const db = new Db(":memory:");
  const project = createProject(db, "Release");
  const other = createProject(db, "Other");
  const lead = createTeamAgent(db, "Lead", project.id);
  const helper = createTeamAgent(db, "Helper", project.id);
  const outsider = createTeamAgent(db, "Outsider", other.id);
  submit(db, lead.chat_id, { id: "delegator", text: "Share the work", mode: "steer" });
  const run = claimRun(db)!;
  const assignment = [{ agentId: helper.id, task: "Prepare a result." }];
  assert.throws(() => setOrchestrator(db, project.id, outsider.id), /agent in this project/);
  assert.throws(() => startDelegation(db, run, "batch", assignment), /assigned project orchestrator/);
  setOrchestrator(db, project.id, lead.id);
  assert.throws(
    () =>
      startDelegation(db, run, "batch", [...assignment, { agentId: outsider.id, task: "Read a different project." }]),
    /same project/,
  );
  assert.equal(db.all("SELECT * FROM agent_exchanges").length, 0);
  assert.equal(db.all("SELECT * FROM runs").length, 1);
  const first = startDelegation(db, run, "valid", assignment);
  const again = startDelegation(db, run, "valid", assignment);
  assert.equal(first[0].recipient_run_id, again[0].recipient_run_id);
  assert.equal(db.all("SELECT * FROM agent_exchanges").length, 1);
  setOrchestrator(db, project.id, null);
  assert.equal("delegate_tasks" in definitions(db, run), false);
  assert.throws(() => startDelegation(db, run, "next", assignment), /assigned project orchestrator/);
  db.raw.close();
});
