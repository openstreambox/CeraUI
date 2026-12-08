# Actualizaciones del sistema en pausa tras una descarga interrumpida

Una actualización del sistema descarga el nuevo sistema en la segunda copia del sistema del dispositivo mientras sigues usando la primera. Si la conexión se corta a mitad de camino, puede que el dispositivo no pueda saber de inmediato si esa segunda copia cambió. Mientras no pueda saberlo, mantiene en pausa las actualizaciones del sistema y muestra un aviso de que la versión preparada "terminó en un estado que el dispositivo no pudo verificar".

Puedes seguir transmitiendo mientras se muestra este aviso. **Iniciar transmisión** no queda bloqueado por él.

**Qué hace el dispositivo por su cuenta.** Vuelve a comprobar al iniciar, cada pocos minutos mientras el aviso está visible y cuando presionas **Buscar sistema y paquetes** en el diálogo de actualizaciones. Cuando la descarga se haya detenido por completo, reiniciar, apagar y el acceso por SSH vuelven a estar disponibles, aunque el aviso siga visible. Cuando el dispositivo puede mostrar que la otra copia del sistema quedó sin cambios, el aviso desaparece y las actualizaciones del sistema se reanudan. La siguiente actualización del sistema espera a que tú la inicies.

**Cuando presionas Buscar sistema y paquetes.** Si el dispositivo todavía no puede mostrar que la otra copia quedó sin cambios, la búsqueda no se inicia. El diálogo de actualizaciones indica **No iniciado** con el motivo y la página muestra el mismo mensaje como advertencia. Reinicia el dispositivo, espera a que vuelva y busca de nuevo.

**Si el mensaje sigue después de reiniciar.** El dispositivo encontró un problema que un reinicio no resuelve, por ejemplo que la otra copia del sistema está configurada para arrancar en el próximo inicio o contiene la versión que se estaba descargando. No vuelvas a grabar la tarjeta ni cambies de copia por tu cuenta. Contacta a soporte e incluye el registro del sistema.

**Si hay otro paso de actualización en curso.** Si presionas la búsqueda mientras otro paso de actualización sigue en curso, tampoco se inicia. La página muestra **No iniciado** con "Ya hay otro paso de actualización en curso." Espera a que termine ese paso y presiona el botón de nuevo.

**Dispositivos que ya muestran el aviso.** Este comportamiento llega con un paquete de software más reciente para el dispositivo. Un dispositivo que ya estaba en pausa de esta forma antes de recibir ese paquete no puede instalar paquetes desde la página de actualizaciones mientras está en pausa; soporte puede instalar el paquete por ti. Después de eso, normalmente basta con reiniciar.
