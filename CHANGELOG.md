# Cambios

## 0.3.4-alpha

- Reconoce botones finales de Canva con textos variables como `Descargar 2 páginas` o `Exportar diseño`.
- Espera a que el botón oficial esté visible y habilitado antes de pulsarlo.
- Prioriza la acción dentro del panel activo de exportación y evita confundirla con el menú anterior.
- Mantiene separada la descarga con marca de agua y solo la usa cuando Canva la ofrece explícitamente.
- Reintenta una vez el botón final si Canva vuelve a renderizar el diálogo antes de iniciar la descarga.

## 0.3.3-alpha

- Incorpora una identidad visual propia basada en libro académico, reproducción y archivo audiovisual.
- Sustituye los iconos de Edge en 16, 32, 48 y 128 px con derivados optimizados del master.
- Unifica el icono de la extensión y la marca mostrada en el encabezado del popup.
- Conserva el master de alta resolución en `icons/logo-master-v1.png`.

## 0.3.2-alpha

- Sustituye la reconstrucción de Canva por el flujo oficial `Compartir → Descargar → PDF Standard/PDF Print`.
- Usa la opción oficial con marca de agua únicamente cuando Canva la ofrece para contenido Premium.
- Conserva el PDF oficial dentro de la carpeta de la lección mediante `onDeterminingFilename`.
- Bloquea `manifest.json`, respuestas JSON y recursos gráficos de marca detectados en páginas intermedias.
- Añade exportación directa para enlaces de Google Drive del tipo `/open?id=` y evita descargar el logo de Drive.
- Si Canva exige licencia y no ofrece marca de agua, registra el error y continúa el curso sin eludir la restricción.
- Detecta el diálogo real de inicio de sesión de Canva y explica que debe autenticarse en el mismo perfil del navegador.

## 0.3.1-alpha

- Impide que imágenes de marca incrustadas en una página de Canva se acepten como recursos descargables.
- Redirige enlaces cortos o intermedios de Canva hacia el generador de PDF cuando terminan en un diseño.
- Detecta la pantalla de carga con el logo de Canva y espera hasta ocho intentos antes de fallar claramente.
- Nunca finaliza un PDF de Canva con una captura reconocida como pantalla de carga.

## 0.3.0-alpha

- Recupera la exportación completa de cursos Skool sobre el motor modular.
- Reincorpora inventario de módulos y lecciones, navegación secuencial, carpetas y reanudación del lote.
- Añade los modos `Todo`, `PDFs + recursos` y `Solo recursos` al frontend académico.
- Mantiene visible el progreso del curso y permite detenerlo sin perder el estado.
- Registra automáticamente los detectores Skool/Loom después de cada navegación del lote.

## 0.2.2-alpha

- Elimina las solicitudes de permisos durante el análisis y la descarga.
- Declara el acceso multimedia HTTPS en el manifiesto de la extensión local.
- Agrupa las variantes técnicas de una grabación en una sola entrada descargable.
- Oculta proveedor, alojamiento y formatos internos en la interfaz.
- Presenta nombres orientados al usuario como `Video de la lección` y `Archivo descargable`.

## 0.2.1-alpha

- Corrige el popup comprimido a unos 140 px durante su apertura.
- Conserva el ancho nativo de 430 px y desplazamiento vertical en Chrome/Edge.

## 0.2.0-alpha

- Nuevo frontend académico basado en jerarquía editorial, capítulos y listas de fuentes.
- Tema claro en papel marfil y tinta académica.
- Tema oscuro espresso/nogal/cognac, sin acentos morados.
- Selector de tema persistente.
- Selección múltiple persistente por trabajo.
- Descarga de selección y descarga individual por fuente.
- Estados de progreso, rechazo y error integrados en la lista.
- Iconografía SVG coherente y componentes adaptados al ancho real del popup.

## 0.1.0-alpha

- Nuevo proyecto independiente; Skool Local Downloader 1.5.7 no se modifica.
- Registro modular de proveedores y plataformas.
- Trabajos persistentes aislados por `jobId`, `tabId` y `frameId`.
- Cola recuperable con concurrencia para archivos directos y exclusión mutua para procesamiento pesado.
- Observador genérico de HTML5, HLS, subtítulos y adjuntos.
- Adaptadores iniciales Mux, Wistia, Bunny Stream y Loom.
- Rechazo visible de DRM, HLS cifrado, DASH, directos y fuentes de propietario no conectadas.
