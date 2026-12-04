# US-QA-03 — Chat access control and encryption

**Suites:** `bun run test:chat-access` (HTTP, new) · `bun run test:chat` (policy engine, existing)
**Code:** `src/services/chat/` (policy, relationships, people, chat.service), `src/controllers/chat.controller.ts`,
`src/routes/chat.routes.ts`, `src/services/realtime.service.ts`. Module guide: `docs/CHAT_MODULE.md`.

The chat is built in-house on MongoDB, Express and Socket.IO. It is **not** Matrix, so the Matrix
audit items in the quotation (homeserver ACLs, room power levels, Olm/Megolm) don't apply.
This page covers the in-house equivalent.

## Result

**Local run, 2026-12-04, main 9924df2: 75 checks passed, 0 failed, 1 finding.**

| Area | What the suite proves |
|---|---|
| Authentication | Every `/chat/*` route answers 401 without a token, and 401 for a token signed with another secret |
| Who a member may start a chat with | Own trainer ✅ allowed. Another member's trainer, a nutritionist they don't see, another member, an admin, and their own trainer once their membership has lapsed → all 403. Trainers and nutritionists can't open threads with members who aren't theirs. The contact list shows only the people a member may reach. |
| Admin-started threads | An admin may message any member. The member may reply (201) but can't start one. |
| Outsiders | Another member, another trainer and an unrelated nutritionist each get **404** (the thread's existence isn't confirmed) on: read thread, read messages, send, mark read, react, report, delete a message and media presign. The thread is absent from their inbox, and they get 403 on admin oversight and on changing the rules. |
| Deleting | Only the sender (or an admin) can delete a message. The other participant gets 404. Deleted text is no longer served to anyone. |
| Admin rules | Turning member↔trainer chat off makes an existing thread read-only at once (403 on send, history still readable). Resetting the rules restores sending. Blocking stops sending and media presign both ways. |
| Media presign | Needs a participant who is allowed to send. Executable and HTML types → 400. Size over the per-kind cap → 400. Keys are namespaced `chat-media/<conversationId>/…`. |

## Findings

1. **Medium: message media isn't verified.** `POST /chat/conversations/:id/messages` stores
   `media.url` and `media.s3Key` exactly as sent (`mediaSchema` checks only that they're
   non-empty). A participant can post a message whose "image" is any outside URL (a phishing
   page shown as a photo), or reference an `s3Key` from another conversation. Fix: require
   `s3Key` to start with `chat-media/<this conversationId>/`, and re-sign the download URL on the
   server from the key. Don't trust a client-supplied `url`.
2. **Low: media links are bearer URLs for 7 days.** The download URL returned by presign is
   signed for 7 days and is stored on the message as-is. Anyone holding the link can fetch the
   file without signing in. Older messages' links also stop working after 7 days. Fix: store
   only the key, and sign a short-lived URL on each `GET …/messages`.
3. **Low: upload size is checked on presign only.** `generatePresignedPutUrl` signs
   `ContentType` but not the length (`_contentLength` is unused), so a client can PUT a bigger
   file than it declared. Fix: use a presigned POST with a `content-length-range` condition, or
   check object size with a HEAD request before accepting the message.
4. **Info: admins can read every conversation** (`/chat/admin/conversations/:id`). This is
   intended oversight for moderation and safeguarding, but members should be told. Add it to the
   in-app privacy notice if it isn't there already.
5. **Info: rate limiting, socket rooms and the policy cache live in one process.** That's fine
   today (single EC2 instance), but it needs the Socket.IO Redis adapter before you scale out
   (see `CHAT_MODULE.md`).

## Encryption

| Layer | State |
|---|---|
| In transit (app/desk ↔ API, Socket.IO) | TLS on `https://api.fitflix.in` / `wss://` |
| At rest: message text | **Plaintext** in MongoDB (`chatmessages.body`) on the EC2 instance. The database runs on localhost without auth (bound to 127.0.0.1). Encryption depends on the EBS volume setting. |
| At rest: media | S3 (`chat-media/…`), with S3's default server-side encryption |
| **End-to-end encryption** | **Not implemented.** The server can read every message. |

### Recommendation: don't build end-to-end encryption

We recommend against adding E2E encryption to this chat:

- **It breaks the features the product relies on.** Admin oversight and moderation
  (`/chat/admin/*`), reports that keep a copy of the flagged message, push previews, server-side
  rules that make threads read-only, and account-deletion purges all need the server to read
  messages. Under E2E, reports would need client-side "franking" and moderation would only see
  what members chose to forward.
- **The threat model doesn't call for it.** These are member↔coach conversations inside one
  company, and the company is a party to them. E2E protects users from the operator. Here the
  operator is meant to supervise (coaching quality, safeguarding, disputes).
- **The cost is high and the risk is real.** It needs a key directory per account, multi-device
  key sync (Flutter app plus web desk), key backup and recovery, and re-keying when a member
  changes trainer. That's weeks of specialist work, and a mistake loses message history for good.

Do these instead (much cheaper, covers the realistic risks):

1. Turn on MongoDB authentication, and EBS encryption on the data volume (or confirm it's on).
2. Back up encrypted and restrict who can reach the instance (already SSM-only, no SSH).
3. Fix findings 1–3 above.
4. If a regulator or client later demands it, add **field-level encryption** of
   `chatmessages.body` with a KMS key (MongoDB CSFLE or app-level AES-GCM). That protects
   database dumps and backups while keeping moderation working.

## Running the suites

```bash
TEST_MONGODB_URL=mongodb://127.0.0.1:27019/chataccess bun run test:chat-access
TEST_MONGODB_URL=mongodb://127.0.0.1:27019/chattest   bun run test:chat
# CHAT_ACCESS_STRICT=1 makes findings fail the run
```

The access suite sets obviously fake AWS keys for its own process so presigning (which is local
computation) returns a URL. Nothing is sent to AWS.
