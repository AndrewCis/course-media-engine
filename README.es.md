# Course Media Engine 0.3.3-alpha

Extensión Manifest V3 separada de Skool Local Downloader. Analiza contenido autorizado, agrupa fuentes por trabajo/pestaña/frame y guarda video o recursos compatibles. En Skool también recorre cursos completos y conserva módulos, lecciones y carpetas.

## Compatibilidad de esta entrega

- Fuentes directas: MP4, MOV, audio, subtítulos y adjuntos enlazados.
- Procesadas localmente: HLS VOD sin cifrar y WebM; salida MP4 cuando corresponde.
- Proveedores iniciales: Mux, Wistia, Bunny Stream, Loom y HTML5 genérico.
- Vimeo y Cloudflare Stream aparecen con diagnóstico, pero exigen una futura conexión oficial del propietario.
- Detecta páginas de Skool, Kajabi, Teachable, Thinkific, Podia, Circle, LearnWorlds y WordPress/LearnDash.
- El adaptador Skool inventaría el curso completo, navega cada lección secuencialmente y reanuda el lote tras cerrar el popup o reiniciar el service worker.
- Modos Skool: **Todo**, **PDFs + recursos** y **Solo recursos**.
- Los diseños Canva se descargan mediante su interfaz oficial en PDF; si Canva ofrece una copia con marca de agua, esa alternativa también es compatible.
- Los enlaces documentales de Google Drive usan sus rutas oficiales de exportación y se rechazan logos, manifiestos y archivos internos de las páginas intermedias.

La extensión no descifra DRM, no procesa HLS cifrado, DASH ni transmisiones en vivo. Tampoco intenta evadir contraseñas, firmas ni permisos.

## Instalación local

1. Abre `chrome://extensions` o `edge://extensions`.
2. Activa **Modo de desarrollador**.
3. Pulsa **Cargar descomprimida** y elige esta carpeta.
4. Abre una lección autorizada y pulsa **Analizar esta pestaña**.
5. Si la fuente aún no aparece, reproduce el video unos segundos.

Los permisos de sitio se solicitan al usar cada página o proveedor. Los trabajos permanecen en `chrome.storage.local` y el service worker reanuda elementos que quedaron en cola.

## Interfaz académica

- Temas claro y oscuro persistentes; el oscuro utiliza una paleta espresso, nogal y cognac.
- Jerarquía editorial por capítulos y listas de fuentes tipo índice, sin tarjetas anidadas.
- Selección múltiple persistente: se marca inicialmente el mejor video y los recursos adjuntos.
- Descarga de la selección o de una fuente individual.
- Estados de error y progreso integrados dentro de cada entrada.

## Arquitectura

- `core/`: trabajos persistentes, selección, permisos y clasificación.
- `providers/`: adaptadores independientes de proveedor.
- `platforms/`: registro de plataformas; sus inventarios completos se añadirán por separado.
- `content/observer.js`: observación de elementos, frames, recursos de red y adjuntos.
- `offscreen/processor.js`: transmux/remux local reutilizado del motor estable.
- `popup/`: interfaz y diagnósticos.
- `tests/`: regresión de aislamiento, selección, adaptadores y rechazos.

## Estado del roadmap

- [x] Motor y contratos comunes.
- [x] Aislamiento por trabajo, pestaña y frame.
- [x] Cola persistente y un procesamiento multimedia pesado a la vez.
- [x] Detector HTML5/HLS y adaptadores Mux, Wistia y Bunny.
- [x] Diagnósticos centrales de rechazo.
- [ ] Inventarios completos para cada plataforma de cursos.
- [ ] Conexiones oficiales de propietario para Vimeo y Cloudflare.
- [ ] Exportación de estructura completa con texto, imágenes y adjuntos por plataforma.

## Autoría

Extensión creada y mantenida por **[Juan Cisneros](https://github.com/AndrewCis)**.

Las funciones de la extensión se desarrollaron con asistencia de ChatGPT.
Claude Code ayudó con el diseño de la interfaz.
