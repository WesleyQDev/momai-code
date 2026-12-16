# MomAI Code

MomAI Code deja que el asistente trabaje en tu código. Ejecuta comandos en el terminal, lee y edita archivos y trabaja dentro de la carpeta del proyecto que autorizaste.

## Qué puedes hacer

- Ejecutar comandos dentro de la carpeta del proyecto aprobado en Windows (PowerShell o Símbolo del sistema) y en Linux o macOS (Bash). Sin un proyecto aprobado, el trabajo se queda en tu carpeta personal; una carpeta aún no permitida se pide primero en el chat.
- Los comandos de terminal sensibles se pausan y piden en el chat antes de ejecutarse (permitir una vez, permitir siempre o denegar): borrar archivos o carpetas, cambios fuertes de Git, publicar paquetes, acciones privilegiadas o del sistema, destruir infraestructura, leer archivos .env y descargar y ejecutar código remoto. Los comandos que borrarían todo, y las herramientas de disco y de arranque, se bloquean sin opción de aprobación.
- Ver y ajustar esas decisiones en la página de la extensión: reglas ordenadas del terminal (permitir, preguntar o bloquear por patrón) y las concesiones "permitir siempre" que diste. Allí también gestionas los proyectos aprobados, eliges el shell del terminal y defines el tiempo límite predeterminado de los comandos.
- Dejar comandos largos en segundo plano: servidores, watchers y builds siguen ejecutándose mientras continúa la conversación, y un comando en primer plano que supera el tiempo límite pasa a segundo plano en lugar de ser terminado. Los terminales en ejecución de la conversación actual se pueden listar, inspeccionar y detener.
- Leer archivos por tramos numerados, hacer cambios puntuales, crear archivos y buscar en todo el proyecto. Al final de cada turno, una tarjeta de cambios enumera lo que cambió; ábrela para revisar el diff y revierte los cambios recientes hechos en el chat si hace falta.
- Llevar imágenes y documentos del chat al proyecto sin mover archivos a mano.

## Ejemplos

- "Lista los archivos del proyecto MomAI y mira qué cambió en package.json."
- "Corrige el import roto en src/index.ts."
- "Ejecuta las pruebas y dime cuáles fallaron."
- "Levanta el servidor de desarrollo en segundo plano y dime la dirección cuando esté listo."
- "Muestra qué cambió en tu último turno."
- "Pon la imagen que adjunté en src/assets."
- "Trabajemos en la carpeta D:\MiSitio."

## Permisos

- **Terminal:** para compilar, ejecutar pruebas, usar Git y correr scripts en tu computador.
- **Archivos (lectura y escritura):** para leer el código, guardar cambios y crear archivos en los proyectos autorizados.
- **Almacenamiento local:** los proyectos aprobados, las solicitudes de carpeta pendientes, el proyecto activo por conversación y tus reglas de terminal se guardan en este dispositivo.

## Compatibilidad

Requiere MomAI 1.23.0 o más reciente. Disponible en Windows, Linux y macOS.
