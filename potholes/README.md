# Potholes: cuáles work requests pasaron de 24 horas y por qué

[`potholes_powerbi.js`](potholes_powerbi.js) se pega en la consola del navegador con un reporte de Power BI abierto.
Busca los work requests de potholes, mide el tiempo entre recibido y completado, revisa si el texto de verdad describe
un pothole, y descarga un Excel. Si le das una capa de carreteras de ArcGIS, también arma un mapa.

## Cómo usarlo

1. En Edge o Chrome abre el reporte donde salen los potholes.
2. Presiona `F12` y entra a **Console**. Si el navegador lo pide, escribe `allow pasting` y presiona Enter.
3. Pega todo el contenido de `potholes_powerbi.js` y presiona Enter. Sale un panel abajo a la derecha.
4. Haz clic en cualquier filtro del reporte. El panel encuentra la tabla y las columnas.
5. Revisa que las fechas y horas del ejemplo tengan sentido. Si no, cambia las columnas ahí mismo.
6. Presiona **Extraer y descargar Excel**.
7. Para el mapa, presiona **Crear mapa de los que pasaron de 24 horas** cuando termine el Excel.

Si recargas la página hay que pegarlo otra vez. Para dejarlo guardado en el navegador: **Sources → Snippets → New snippet**,
pega el script, guarda con `Ctrl+S` y córrelo con `Ctrl+Enter`.

### Enlaces de ArcGIS (opcionales)

Se pegan en **Más opciones** o al principio del script, en `CFG`:

| Enlace | Para qué sirve |
|---|---|
| `mapa` | Un mapa o una capa que tenga el número de work request y su edad en días. Confirma las fechas con otra fuente |
| `carreteras` | Una capa con condado, tipo de ruta, número y millas. Sin ella no se puede hacer el mapa. Acepta varias, separadas por un espacio: si la primera falla, prueba la siguiente |

## Qué trae el Excel

| Hoja | Qué tiene |
|---|---|
| Resumen | Totales, porcentaje mínimo y máximo, y las cuentas por tipo de texto, situación, motivo, distrito y condado |
| Más de 24 horas | Solo los que pasaron, del que más tardó al que menos, con motivo y evidencia |
| No parecen potholes | Los dudosos y los que describen otro trabajo, con el texto en que se basa |
| Todos | Cada work request con recibido, completado, horas y las demás columnas del reporte |
| Filas originales | Solo aparece si un work request sale en varias filas |
| Notas | Qué columnas se usaron y cómo se calculó todo |

## Cómo decide

- **Más de 24 horas:** completado menos recibido, en horas corridas. Cuentan noches, fines de semana y feriados.
  Los que no se han completado se miden hasta la última fecha que aparece en los datos.
- **Si el sistema no guarda la hora:** completado el mismo día es "No", dos días después o más es "Sí", y al día
  siguiente es "No se puede saber". Por eso el Resumen da un porcentaje mínimo y uno máximo: el real está entre los dos.
- **Hora de 12 horas:** si el AM/PM está en otra columna, el panel la busca. Si la hora nunca pasa de las 12:59 y no
  hay una columna de AM/PM escogida, el panel avisa.
- **¿Es pothole?** Que el tipo de actividad diga "pothole" no basta, así que se leen los textos:

  | Resultado | Qué quiere decir |
  |---|---|
  | Sí | Lo dice quien evaluó o hizo el trabajo |
  | Sí, según el reporte | Solo lo dice quien llamó |
  | Dudoso | Quien llamó dijo pothole y la evaluación pide otro trabajo, o no lo encontraron |
  | Parece que no | El texto describe otra cosa: drenaje, topes, base, señales, árboles |
  | No se sabe | No hay texto, o no dice qué era |

  Se reconoce por palabras y puede fallar. Nada se borra: lee "Texto en que se basa" antes de sacar uno de la cuenta.
- **Motivo:** sale primero de una columna de motivo, después de los comentarios, luego de si la evaluación pide un
  trabajo mayor, y por último de lo que muestran el estado y las fechas. Si no hay nada, dice "Sin motivo en los datos".
  Lee la columna Evidencia antes de usarlos.
- **Closed no es lo mismo que Completed:** si el sistema usa los dos estados y un "Closed" no trae fecha de completado,
  sale como "Cerrado sin reparación registrada".
- **Doble confirmación:** compara los días contra la edad del mapa de ArcGIS y contra la columna de días del reporte, si
  existen. Coincide con 1 día de diferencia o menos.

## El mapa

Es una página aparte que se puede abrir o guardar. El color dice cuántos días tomó cada uno. Tiene filtros, lista, foto
aérea y un CSV con latitud y longitud que ArcGIS abre como capa.

El script no busca coordenadas en el reporte: ubica cada work request por su condado, su ruta y su milla. Si no dice la
milla, el punto va en la **mitad de la carretera** y la ficha lo aclara; al escogerlo se marca la carretera completa.

## Límites

- No aplica los filtros que tenga puestos el reporte. Trae todos los potholes que tu cuenta puede ver, así que los
  totales pueden ser distintos a los de la pantalla. Para un periodo específico usa las fechas del panel.
- Solo lee. No cambia nada en el sistema.
- No descarga nombre, dirección, teléfono ni correo de quien reportó, ni los usuarios del sistema, cuando esas columnas
  se reconocen por su nombre. Los textos libres pueden traer datos personales que alguien escribió a mano: revísalos
  antes de compartir el archivo.
- Sin los enlaces de ArcGIS no manda nada a otro sitio. Con ellos, le pide a ArcGIS las carreteras por condado, tipo y
  número de ruta. El fondo del mapa viene de Esri, que solo ve qué zona estás mirando.

## Si algo falla

Presiona **Copiar diagnóstico** en el panel. Copia los nombres de tablas y columnas y los errores, sin registros ni
contraseñas. No compartas archivos HAR del portal, porque pueden llevar tu sesión abierta.
