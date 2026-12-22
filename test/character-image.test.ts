import assert from "node:assert/strict";
import test from "node:test";
import { CharacterImages } from "../character-image.ts";
import { characterLayout, placeSprite } from "../layout.ts";

const layout = characterLayout({ widthPx: 9, heightPx: 18 });
const pose = { state: "idle", frame: 0 } as const;

test("moving the terminal column or returning to a pose reuses the image until the character changes", () => {
	const images = new CharacterImages(42);
	const sprite = { width: 1, height: 1, rgba: new Uint8Array([255, 0, 0, 255]) };
	const first = placeSprite(layout, sprite, 0, 8, 1, 80)!;
	const second = placeSprite(layout, sprite, 0, 10, 1, 80)!;
	const original = images.get(0, pose, layout, sprite, first);
	// A stale encoding has the old pixels even after the source pixels change.
	sprite.rgba.set([0, 255, 0, 255]);
	assert.notEqual(first.col, second.col);
	assert.equal(images.get(0, pose, layout, sprite, second), original);
	const otherPose = { ...pose, frame: 1 };
	const green = images.get(0, otherPose, layout, sprite, second);
	assert.notEqual(green, original);
	assert.equal(images.get(0, pose, layout, sprite, second), original);
	assert.equal(images.get(1, pose, layout, sprite, second), green);
});

test("older poses are evicted when the cache exceeds 64 images", () => {
	const images = new CharacterImages(42);
	const sprite = { width: 1, height: 1, rgba: new Uint8Array([255, 0, 0, 255]) };
	const placed = placeSprite(layout, sprite, 0, 8, 1, 80)!;
	const original = images.get(0, pose, layout, sprite, placed);
	for (let frame = 1; frame <= 64; frame++) images.get(0, { ...pose, frame }, layout, sprite, placed);
	sprite.rgba.set([0, 255, 0, 255]);
	assert.notEqual(images.get(0, pose, layout, sprite, placed), original);
});
