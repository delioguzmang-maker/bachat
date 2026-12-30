# Potholes: cuáles work requests pasaron de 24 horas y por qué

[`potholes_powerbi.js`](potholes_powerbi.js) se pega en la consola del navegador con un reporte de Power BI abierto.
Busca los work requests de potholes, mide el tiempo entre recibido y completado, y descarga un Excel.

## Cómo usarlo

1. En Edge o Chrome abre el reporte donde salen los potholes.
2. Presiona `F12` y entra a **Console**. Si el navegador lo pide, escribe `allow pasting` y presiona Enter.
3. Pega todo el contenido de `potholes_powerbi.js` y presiona Enter. Sale un panel abajo a la derecha.
4. Haz clic en cualquier filtro del reporte. El panel encuentra la tabla y las columnas de fecha.
5. Revisa que las fechas del ejemplo tengan sentido. Si no, cambia las columnas ahí mismo.
6. Presiona **Extraer y descargar Excel**.

Si recargas la página hay que pegarlo otra vez. Para dejarlo guardado en el navegador: **Sources → Snippets → New snippet**,
pega el script, guarda con `Ctrl+S` y córrelo con `Ctrl+Enter`.

## Qué trae el Excel

| Hoja | Qué tiene |
|---|---|
| Resumen | Totales, motivos, y las cuentas por distrito y condado si el reporte trae esas columnas |
| Más de 24 horas | Solo los que pasaron, del que más tardó al que menos, con motivo y evidencia |
| Todos | Cada work request con recibido, completado, horas y las demás columnas del reporte |
| Filas originales | Solo aparece si un work request sale en varias filas |
| Notas | Qué columnas se usaron y cómo se calculó todo |

## Cómo decide

- **Más de 24 horas:** completado menos recibido, en horas corridas. Cuentan noches, fines de semana y feriados.
  Los que no se han completado se miden hasta la última fecha que aparece en los datos.
- **Si el sistema no guarda la hora:** completado el mismo día es "No", dos días después o más es "Sí", y al día
  siguiente es "No se puede saber".
- **Motivo:** sale primero de una columna de motivo, después de los comentarios, y por último de lo que muestran el
  estado y las fechas. Si no hay nada, dice "Sin motivo en los datos". Los que vienen de comentarios se reconocen por
  palabras y pueden fallar: lee la columna Evidencia antes de usarlos.
- **Closed no es lo mismo que Completed:** si el sistema usa los dos estados y un "Closed" no trae fecha de completado,
  sale como "Cerrado sin reparación registrada".

## Límites

- No aplica los filtros que tenga puestos el reporte. Trae todos los potholes que tu cuenta puede ver, así que los
  totales pueden ser distintos a los de la pantalla. Para un periodo específico usa las fechas del panel.
- Solo lee. No cambia nada en el sistema ni manda datos a otro sitio.
- No descarga nombre, teléfono ni correo de quien reportó, cuando esas columnas se reconocen por su nombre.

## Si algo falla

Presiona **Copiar diagnóstico** en el panel. Copia los nombres de tablas y columnas y los errores, sin registros ni
contraseñas. No compartas archivos HAR del portal, porque pueden llevar tu sesión abierta.
