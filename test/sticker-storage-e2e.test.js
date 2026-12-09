const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp, login, freePort, startOidc } = require('./e2e-harness');

const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13]);

function upload(app, cookie, bytes, name) {
    return fetch(`http://127.0.0.1:${app.port}/stickers?${new URLSearchParams({ name })}`, {
        method: 'POST',
        headers: { cookie, 'content-type': 'image/png' },
        body: bytes
    });
}

function getStickers(app, cookie) {
    return fetch(`http://127.0.0.1:${app.port}/stickers`, { headers: { cookie } });
}

test('environment storage limit blocks new sticker images for every user', async t => {
    const oidc = await startOidc();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sticker-storage-e2e-'));
    const sessionsFile = path.join(dir, 'sessions.json');
    const app = createApp({
        issuer: oidc.issuer,
        sessionsFile,
        port: await freePort(),
        env: { STICKER_STORAGE_MAX_BYTES: String(PNG.length) }
    });
    t.after(async () => {
        await app.stop().catch(() => {});
        oidc.close();
        fs.rmSync(dir, { recursive: true, force: true });
    });
    await app.start();

    const alice = await login(app, oidc, 'alice');
    const bob = await login(app, oidc, 'bob');
    const first = await upload(app, alice, PNG, 'first.png');
    assert.equal(first.status, 201);
    const firstSticker = await first.json();

    const duplicate = await upload(app, bob, PNG, 'duplicate.png');
    assert.equal(duplicate.status, 201);
    assert.equal((await duplicate.json()).id, firstSticker.id);

    const blocked = await upload(app, bob, Buffer.concat([PNG, Buffer.from([1])]), 'second.png');
    assert.equal(blocked.status, 507);
    assert.match((await blocked.json()).error, /storage is full/i);
});

test('per-user sticker limit is enforced for uploads and library additions', async t => {
    const oidc = await startOidc();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sticker-user-limit-e2e-'));
    const app = createApp({
        issuer: oidc.issuer,
        sessionsFile: path.join(dir, 'sessions.json'),
        port: await freePort(),
        env: { STICKER_UPLOAD_LIMIT: '1' }
    });
    t.after(async () => {
        await app.stop().catch(() => {});
        oidc.close();
        fs.rmSync(dir, { recursive: true, force: true });
    });
    await app.start();

    const alice = await login(app, oidc, 'alice');
    const bob = await login(app, oidc, 'bob');
    const first = await upload(app, alice, PNG, 'first.png');
    assert.equal(first.status, 201);
    const sticker = await first.json();
    const aliceLibrary = await (await getStickers(app, alice)).json();
    assert.deepEqual(aliceLibrary.quota, { limit: 1, used: 1, remaining: 0 });

    const blockedUpload = await upload(app, alice, Buffer.concat([PNG, Buffer.from([1])]), 'second.png');
    assert.equal(blockedUpload.status, 429);

    const linked = await fetch(`http://127.0.0.1:${app.port}/stickers/${sticker.id}/library`, {
        method: 'POST',
        headers: { cookie: bob }
    });
    assert.equal(linked.status, 200);
    const bobLibrary = await (await getStickers(app, bob)).json();
    assert.deepEqual(bobLibrary.quota, { limit: 1, used: 1, remaining: 0 });

    const bobBlocked = await upload(app, bob, Buffer.concat([PNG, Buffer.from([2])]), 'bob-second.png');
    assert.equal(bobBlocked.status, 429);

    const deleted = await fetch(`http://127.0.0.1:${app.port}/stickers/${sticker.id}`, {
        method: 'DELETE',
        headers: { cookie: alice }
    });
    assert.equal(deleted.status, 200);
    const afterDelete = await upload(app, alice, Buffer.concat([PNG, Buffer.from([3])]), 'after-delete.png');
    assert.equal(afterDelete.status, 201);
    const secondSticker = await afterDelete.json();
    const blockedLibraryAdd = await fetch(`http://127.0.0.1:${app.port}/stickers/${secondSticker.id}/library`, {
        method: 'POST',
        headers: { cookie: bob }
    });
    assert.equal(blockedLibraryAdd.status, 429);
    assert.match((await blockedLibraryAdd.json()).error, /sticker limit/i);
});

test('zero per-user sticker limit is unlimited', async t => {
    const oidc = await startOidc();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sticker-unlimited-e2e-'));
    const app = createApp({
        issuer: oidc.issuer,
        sessionsFile: path.join(dir, 'sessions.json'),
        port: await freePort(),
        env: { STICKER_UPLOAD_LIMIT: '0' }
    });
    t.after(async () => {
        await app.stop().catch(() => {});
        oidc.close();
        fs.rmSync(dir, { recursive: true, force: true });
    });
    await app.start();

    const alice = await login(app, oidc, 'alice');
    assert.equal((await upload(app, alice, PNG, 'first.png')).status, 201);
    assert.equal((await upload(app, alice, Buffer.concat([PNG, Buffer.from([1])]), 'second.png')).status, 201);
    const library = await (await getStickers(app, alice)).json();
    assert.deepEqual(library.quota, { limit: 0, used: 2, remaining: null });
});

test('per-user quota reports existing libraries that exceed the configured maximum', async t => {
    const oidc = await startOidc();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sticker-over-limit-e2e-'));
    const stickersDir = path.join(dir, 'stickers');
    fs.mkdirSync(stickersDir);
    const ids = ['aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'];
    const existing = ids.map((id, index) => ({
        id,
        file: `${id}.png`,
        name: `existing-${index}.png`,
        type: 'image/png',
        size: PNG.length,
        ownerIds: ['sub-alice']
    }));
    for (const sticker of existing) {
        fs.writeFileSync(path.join(stickersDir, sticker.file), PNG);
    }
    fs.writeFileSync(path.join(stickersDir, 'stickers.json'), JSON.stringify({ stickers: existing }));

    const app = createApp({
        issuer: oidc.issuer,
        sessionsFile: path.join(dir, 'sessions.json'),
        port: await freePort(),
        env: { STICKER_UPLOAD_LIMIT: '1' }
    });
    t.after(async () => {
        await app.stop().catch(() => {});
        oidc.close();
        fs.rmSync(dir, { recursive: true, force: true });
    });
    await app.start();

    const alice = await login(app, oidc, 'alice');
    const library = await (await getStickers(app, alice)).json();
    assert.deepEqual(library.quota, { limit: 1, used: 2, remaining: 0 });
});
