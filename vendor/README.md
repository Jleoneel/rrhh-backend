# Dependencias incluidas en el repositorio

`xlsx-0.20.3.tgz` — SheetJS 0.20.3, descargado de
<https://cdn.sheetjs.com/xlsx-0.20.3/xlsx-0.20.3.tgz>. La versión publicada en
npm (0.18.5) tiene dos fallos de seguridad al leer archivos y SheetJS ya no
publica allí las corregidas. Se incluye el archivo para que instalar no dependa
de otro sitio; `package-lock.json` guarda su huella.
