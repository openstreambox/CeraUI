# Actualizaciones del sistema en pausa tras una descarga interrumpida

Una actualización del sistema descarga el nuevo sistema en la segunda copia del sistema del dispositivo mientras sigues usando la primera. Si la conexión se corta a mitad de camino, puede que el dispositivo no pueda saber de inmediato qué dejó la descarga en esa segunda copia. Mientras no pueda mostrar que la segunda copia no contiene nada desde lo que arrancaría, mantiene en pausa las actualizaciones del sistema y muestra un aviso de que la versión preparada "terminó en un estado que el dispositivo no pudo verificar".

Puedes seguir transmitiendo mientras se muestra este aviso. **Iniciar transmisión** no queda bloqueado por él, y el acceso por SSH tampoco.

**Qué hace el dispositivo por su cuenta.** Vuelve a comprobar al iniciar, cada pocos minutos mientras el aviso está visible y cuando presionas **Buscar actualizaciones** en el diálogo Actualizaciones de software. Cuando puede mostrar que seguirá arrancando desde la copia que usa ahora y que la segunda copia no contiene ninguna versión desde la que pueda arrancar, el aviso desaparece y las actualizaciones del sistema se reanudan. La siguiente actualización del sistema espera a que tú la inicies.

**Reiniciar y apagar.** Mientras el aviso está visible, el dispositivo vuelve a leer su configuración de arranque justo antes de cada reinicio o apagado. Solo continúa cuando la descarga se detuvo y la copia que usa ahora es la que arrancará la próxima vez. Si no, rechaza la solicitud como una actualización en curso y sigue funcionando.

**Cuando presionas Buscar actualizaciones.** Si el dispositivo todavía no puede mostrarlo, la búsqueda no se inicia. El diálogo Actualizaciones de software indica **No iniciado** con el motivo y la página muestra el mismo mensaje como advertencia. Vuelve a buscar más tarde. Si el mensaje sigue apareciendo, contacta a soporte e incluye el registro del sistema. No vuelvas a grabar la tarjeta ni cambies de copia del sistema por tu cuenta.

**Si hay otro paso de actualización en curso.** Si presionas la búsqueda mientras otro paso de actualización sigue en curso, tampoco se inicia. La página muestra **No iniciado** con "Ya hay otro paso de actualización en curso." Espera a que termine ese paso y presiona el botón de nuevo.

**Dispositivos que ya muestran el aviso.** Este comportamiento llega con un paquete de software más reciente para el dispositivo. Las actualizaciones de paquetes siguen funcionando mientras las del sistema están en pausa, así que **Revisar paquetes** y **Actualizar** en el diálogo Actualizaciones de software lo instalan. Un aviso que ya estaba visible antes de instalar ese paquete se mantiene, porque el dispositivo no registró desde qué copia empezó esa descarga. Reiniciar, apagar y SSH siguen las reglas de arriba. Contacta a soporte para quitar el aviso.
