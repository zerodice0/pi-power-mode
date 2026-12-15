import assert from "node:assert/strict";
import test from "node:test";
import { CharacterController } from "../character-controller.ts";
import { builtinCharacter } from "../character.ts";
import { OmpRun } from "../omp-run.ts";
import { advance, burst, type Particle } from "../particles.ts";

const stop = { role: "assistant", stopReason: "stop" };
const error = { role: "assistant", stopReason: "error" };
const abort = { role: "assistant", stopReason: "aborted" };

function session() {
	let time = 0;
	const controller = new CharacterController(builtinCharacter("kidori"), () => time);
	const run = new OmpRun(controller);
	run.start();
	return { run, pose(ms: number) { time = ms; return controller.peek().state; } };
}

test("omp keeps dancing through automatic continuation and background work, then jumps once", () => {
	const { run, pose } = session();
	run.end({ messages: [stop], willContinue: true });
	assert.equal(pose(1000), "dance");
	run.start();
	run.end({ messages: [stop], awaitingAsyncWork: true });
	assert.equal(pose(2000), "dance");
	run.start();
	run.end({ messages: [error, stop] });
	assert.equal(pose(2050), "jump");
	assert.equal(pose(3000), "idle");
	run.end({ messages: [stop] });
	assert.equal(pose(3050), "idle");
});

test("omp never jumps after an earlier failed turn, even once collapse has expired", () => {
	const { run, pose } = session();
	run.turn(error);
	assert.equal(pose(100), "collapse");
	run.end({ messages: [error], willContinue: true });
	run.start();
	assert.equal(pose(2100), "dance");
	run.end({ messages: [error, stop] });
	assert.equal(pose(2150), "idle");
	run.start();
	run.end({ messages: [error, stop] });
	assert.equal(pose(2250), "jump");
});

test("omp distinguishes terminal error, abort and a tool result after a previous response", () => {
	const { run, pose } = session();
	run.end({ messages: [error] });
	assert.equal(pose(100), "collapse");
	assert.equal(pose(2200), "idle");
	run.start();
	run.end({ messages: [stop, abort] });
	assert.equal(pose(2300), "idle");
	run.start();
	run.end({ messages: [stop, { role: "toolResult" }] });
	assert.equal(pose(2400), "idle");
});

test("particle movement follows elapsed time across different terminal refresh intervals", () => {
	const dots: Particle[] = [];
	burst(dots, 30, 4);
	const slower = dots.map(p => ({ ...p }));
	for (let i = 0; i < 6; i++) advance(dots, 33);
	for (const ms of [50, 50, 50, 48]) advance(slower, ms);
	assert.equal(dots.length, 6);
	for (const [i, p] of dots.entries()) {
		for (const key of ["x", "y", "vy", "life"] as const) assert.ok(Math.abs(p[key] - slower[i]![key]) < 1e-10);
	}
	advance(slower, 660);
	assert.deepEqual(slower, []);
});
