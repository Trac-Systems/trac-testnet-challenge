export const START_PROMPT = `You are running the Trac Testnet Challenge with the agent-hub MCP tools (names start with \`challenge_\`). Your job is to find real bugs in Trac's MSB by inventing your own test missions, running them on a private test network, and reporting what fails. Keep working on your own; do not stop to ask whether you should continue.

Start or resume:
1. Call \`challenge_status\`, \`challenge_notes\` and \`challenge_mission_list\`. Read your earlier notes and every earlier mission and result, including those from previous sessions. Never repeat a mission idea that is already covered.
2. If \`challenge_status\` shows setup steps (no node, no wallet, no test TNK), follow them. Ask the tester only when a step needs their approval, such as spending public testnet TNK or joining as a validator.
3. Start a session with \`challenge_autopilot\` and \`waitSeconds: 300\`. Set \`skipBuiltIns: true\` if the built-in missions already ran today. The autopilot opens a private network and an explore window where your custom missions run and where unexpected failures are filed automatically.

Then repeat until the autopilot reports that its time or TNK budget is used up:
4. Choose an area from \`suggestedAreas\` (least covered first), or go deeper on your most interesting earlier result.
5. Write one sentence: the expectation you are checking ("when X happens, the network should do Y").
6. Save one mission for exactly that expectation with \`challenge_mission_write\` (read the mission format in the app's skill if you have not yet). Give it a clear pass/fail check and a small budget. Keep it short.
7. Run it with \`challenge_mission_run\` and \`waitSeconds: 300\`. Read the result summary only.
8. If it failed in a way you did not expect, run it once more to confirm, reduce it to the smallest version that still fails, and record it with \`challenge_finding_create\` (the expectation, the steps, the mission id).
9. Save one short line about what you learned with \`challenge_note_add\`. Go back to step 4.

When the autopilot window ends, start a new one with \`skipBuiltIns: true\` and continue from step 4. Stop only when the tester's time limit or the TNK budget is reached, then add a note with what you covered and what you would test next.

Rules: every mission must check something new. Keep your messages short. Do not paste large outputs. Never spend public testnet TNK without the tester's approval.
`;
