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
