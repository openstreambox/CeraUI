# Stream ID handling

SRT Stream IDs may be bearer publish keys. Treat all IDs as secrets, including
ordinary relay labels: no opt-out or stored-value reveal is needed to use them.
Existing saved values keep working without migration. The engine receives the
same value. Config writes use owner-only permissions (0600); values must remain
recoverable on disk for the engine. This is access control, not disk encryption.
Previously created files gain these permissions on the next save.

`streaming.setConfig` and `streaming.start` accept `srt_streamid` and
`relay_streamid_override`: omission retains, a nonempty string replaces, and
`""` clears. One omission does not retain: when the request moves the destination
(a manual receiver, a managed slot, a stream ID of its own, another relay or
another account), the saved `relay_streamid_override` is cleared, so the previous
receiver's key never goes to the new one. Saving the same manual receiver or slot
again clears it too. Config pulls, pushes, and applied replies omit these values and
report `srt_streamid_configured` / `relay_streamid_override_configured` instead.
Remote status and remote command results carry neither the IDs nor these flags:
a remote viewer needs stream health, not whether a publish key is saved.
There is no hash or suffix hint: low-entropy IDs should not have an offline
verification oracle, and no hint is needed for retain/replace/clear.
Clients must not round-trip a blank displayed field when retaining a saved ID.
Older clients must upgrade together with the backend. Managed account/catalog
credentials have their existing authenticated contract; these write-only fields
cover the manually configured ID and relay override.

The field starts empty and masked. Show/hide reveals only newly typed text.
Leaving an untouched field retains the saved value. A field emptied by hand looks
the same and retains it too; only Clear schedules an explicit clear on Save. An own
receiver without a saved ID is saved with an empty one: the device refuses to start
towards it while the ID was never stated. Cancelling leaves the saved value intact.
The same behavior applies to secret keys and non-secret IDs. Logs and debug traces
scrub ID fields and
retained whole tokens in text/errors (including URL-encoded and JSON-escaped forms); downloaded journals scrub whole lines
containing labelled IDs, including older records. Already copied logs or backups
cannot be recalled. Rotate any publish key that was previously disclosed.

Token boundaries include letters, numbers and underscores: an ID embedded in
an identifier such as `stream_abc123.ts` is intentionally left intact. Short
numeric IDs can also match components of dotted numbers. Unicode normalization
is not performed. Longer overlapping retained values are scrubbed first.
After replacement, unlabelled historical entries containing the old value can
no longer be identified by value; labelled records remain scrubbed.

**The Stream ID travels in clear on the wire, even with SRT encryption on.**
This change protects local access, the UI and logs; it does not protect the ID
in transit or enable SRT payload encryption. Use a trusted network or a separate
secure transport when the Stream ID must remain confidential in transit.

## Uso (es-419)

El ID de transmisión puede ser una clave de publicación. El campo queda vacío y
oculto: Mostrar solo revela lo que acabas de escribir. Déjalo sin cambios para
conservar el valor guardado, escribe un valor nuevo para reemplazarlo o usa
Borrar y Guardar para eliminarlo. Vaciar el campo a mano también conserva el valor
guardado. Cancelar conserva el valor anterior. Los
valores guardados siguen funcionando sin migración, incluso los ID que no son
secretos. La API local devuelve solo si hay un valor configurado, nunca el
valor; el acceso remoto no recibe ni el valor ni esa indicación.

El ID viaja sin cifrar por la red incluso con el cifrado SRT activado. Esta
protección limita el acceso local y la exposición en la interfaz y los registros;
no cifra el disco ni protege el ID durante el transporte. Los archivos de
configuración se guardan con permisos 0600 en la próxima escritura. Si una clave
se expuso antes en registros o copias, cámbiala; no se pueden retirar las copias.

## Diagnostic serialization

Retained IDs are scrubbed from string leaves of class instances and `toJSON`
results, and from UTF-8 Buffer contents when logs are serialized. Common form,
URL, inspection and JSON escape encodings are matched longest first. Labelled
secret lines are scrubbed without removing unrelated stack frames; a source
path containing `stream-id` is not a secret label.

Los registros filtran los valores guardados en objetos, resultados de `toJSON`
y contenido UTF-8 de Buffer, incluidas las codificaciones habituales. Se
conservan los marcos de diagnóstico que no contienen valores secretos.

Unretained labelled IDs are also blanked in prose and command-line diagnostics,
including assigned dotted fields (`cfg.streamid=…`) and doubly escaped JSON
(`\"srt_streamid\":\"…\"`). The whole labelled line is blanked. For multiline
labelled values, the rest of the message is blanked up to the next stack frame;
in a downloaded journal it also ends at the next record (a line that does not
start with whitespace). Stack paths and unrelated frames remain available for
diagnosis.

A line that only names the field stays readable: a stack frame whose function
is called `streamId`, or a message where the label is followed by nothing or by
a fixed phrase such as "not specified", "missing" or "required", with only plain
words before it (`SRT streamid not specified`). Any other labelled line is
blanked, even prose such as `srt_streamid must be at most 512 characters`,
because a value could sit in it.

Los ID etiquetados se ocultan aunque ya no estén guardados, incluso en mensajes,
argumentos, campos con punto (`cfg.streamid=…`) y JSON con doble escape. Si el
valor ocupa varias líneas, se oculta el resto del mensaje hasta el siguiente
marco de la pila; en un registro descargado, también termina en el siguiente
registro. Las líneas que solo nombran el campo (por ejemplo,
`SRT streamid not specified` o un marco de pila) se conservan; cualquier otra
línea con la etiqueta se oculta completa.
