## SSH KEYS ARE THE DEVICE'S LIST, NOT A DRAFT [EXISTS]

`SshKeysField.svelte` sits in `SshDialog.svelte` under the password block. It
lists, adds and removes the public keys the default SSH user can log in with.
Password login is a separate control, and this field never changes it.

- **The list on screen is the device's answer.** Every add and remove response
  carries the full list (`keys`, `otherLines`), and the field adopts it after a
  success and after a refusal alike. It never inserts or drops a row on its own.
- **Three outcomes, one band.** Results go through `MutationOutcomeBand`
  (`name="ssh-keys"`): `applied`, `refused` with the reason's own sentence, or
  `unknown` when the call threw. After `unknown` the field reloads the list
  quietly, because the write may or may not have landed.
- **Every refusal has its own sentence.** `sshKeyRefusalMessage`
  (`lib/helpers/ssh-keys.ts`) is a `switch` over `SshKeyRefusal` with no
  `default` arm and no `??` fallback ([Contract 29](every-refusal-an-operator-can-trigger-has-its-own-message.md)).
  A new refusal token fails `check` until it has copy.
- **Two checks run in the page, the rest on the device.** `localSshKeyRefusal`
  refuses text with a `PRIVATE KEY` marker (`private_key`) and text past
  `SSH_KEY_INPUT_MAX_LENGTH` (`too_long`) before any call, so neither reaches
  the wire. Both use the constants the backend and the schema use. Every other
  check is the device's.
- **A refused draft stays, except a private key.** The operator can fix a
  malformed line in place. A private key is cleared at once, whether the page
  or the device refused it, and never echoed back.
- **The confirmation names the saved key.** A successful add answers with
  `added`, the key the device saved, and the band names it. Without `added` the
  band says "Key added." rather than guessing from the list, which another tab
  may have changed meanwhile.
- **"No keys" and "couldn't read" are different answers.** `store_unavailable`
  (a device without the key store) hides the input and shows a plain notice. A
  failed load shows a retry button, never an empty list.
- **Lines the backend does not manage stay put.** `otherLines` counts lines the
  list does not show: keys with options, keys of other types and malformed
  lines. Blank and `#` comment lines are not counted. The field shows only the
  count, and the backend keeps all of those lines on every write.
- **A full key file is its own refusal.** `too_many_keys` is the key count;
  `store_full` is the file's byte bound, which lines the list does not show can
  fill on their own. Each has its own sentence.
- **Rows are keyed and removed by SHA256 fingerprint.** The comment is only a
  label. A key without one renders the "Unnamed key" stand-in. Each remove
  button is described by its row's fingerprint (`aria-describedby`), so two
  unnamed keys stay distinguishable.
- **Room to grow.** The backend module takes an account, `user` only today, and
  the wire does not carry one yet. Root's keys and turning password login off
  would be separate controls with their own outcomes, not options of this field.

Tests: `lib/helpers/osb-ssh-keys.test.ts`, `main/dialogs/osb-SshKeysField.test.ts`;
backend `src/tests/osb-ssh-keys.test.ts`, `src/tests/osb-ssh-keys-rpc.test.ts`.
