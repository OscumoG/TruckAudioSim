# TruckAudioSim

Escucha Spotify, VLC u otra fuente de audio como si las bocinas estuvieran en la cabina de tu camión en **Euro Truck Simulator 2** o **American Truck Simulator**. Incluye el editor 3D adaptado de Trucker AUX y 150 perfiles Realista, 5.1 y 7.1. También puedes usarlo para escuchar música con el juego cerrado.

## Acústica y prueba de bocinas

En **Acoustics**, activa **Enable acoustics** para el perfil que estés usando.
El motor calcula reflejos de primer y segundo orden con las dimensiones de
**Bounds** y aproxima la absorción de cristales, techo, piso y tapicería.
Las reflexiones y la reverberación corta se mezclan antes del audio espacial.
**Use vehicle defaults** carga valores estimados para ese habitáculo. Los
valores cambian con el tamaño de la cabina y su tipo. Los de los autobuses
tienen más tiempo de caída y el Volvo 9700 DD puede separar acústicamente sus
dos pisos. Los parámetros son estimaciones basadas en la geometría de los
perfiles y no provienen de mediciones individuales de los vehículos.

**Left/Right window open** define manualmente cuánto sonido escapa por cada
lado desde la cámara exterior. Abrir una ventana también acorta el decaimiento
interior. El SDK 1.16 no reporta la apertura de las ventanas del juego.

En **Equalizer**, activa **Enable equalizer** para ajustar de −9 a +9 dB
las bandas de 80, 250, 1000, 3000 y 8000 Hz. El ecualizador se guarda por
perfil y funciona de forma independiente de **Acoustics**. **Reset to flat**
pone las cinco bandas a 0 dB.

Pulsa **▶** junto a una bocina para escuchar una señal corta en su posición
actual. El botón utiliza una ganancia de prueba fija y, durante la captura
en vivo, interrumpe brevemente la música. Requiere seleccionar una salida.

## Linux

La edición Linux x86-64 usa PipeWire o PulseAudio y audio binaural para auriculares. Para ETS2/ATS bajo Proton o Wine reutiliza ambos DLL de Windows con un puente de telemetría. El juego nativo usa un plugin del SDK para la cabina y la electrónica. [Instalación y compilación en Linux](docs/LINUX.md)

## Instalar en Windows

1. Descarga el instalador cuando esté disponible en [Releases](https://github.com/OscumoG/TruckAudioSim/releases). Ejecuta `TruckAudioSim-v0.27.1-Setup-Windows-x64.exe` en Windows 10 u 11 de 64 bits y abre **TruckAudioSim** desde Inicio. El instalador beta está sin firma digital.
2. Con el juego cerrado, abre **Camera → Install ETS2 / ATS plugins…** y selecciona la carpeta del juego. Si necesitas copiar los DLL manualmente, están en la carpeta `plugin` de TruckAudioSim. Coloca `scs-telemetry.dll` y `trucker_aux_camera.dll` en `bin\win_x64\plugins\` del juego.
3. Abre el juego y acepta el aviso de funciones avanzadas del SDK. En TruckAudioSim selecciona **Camera → Mode → Raw Camera** para seguir la vista dentro y fuera de la cabina.

## Configurar el audio

1. En **Audio → Spatial renderer**, elige **Windows Spatial Sound (system selected)** para usar Dolby Atmos, Windows Sonic o DTS Headphone:X activos en Windows, o **TruckAudioSim HRTF (binaural)** para usar la misma convolución SOFA que en Linux. Este modo usa auriculares y no necesita un proveedor espacial de Windows; intenta usar WASAPI RAW. Si no está disponible, desactiva el sonido espacial y las mejoras del dispositivo para evitar procesamiento doble. Puedes cambiar de motor durante la reproducción: el motor de salida se sustituye automáticamente sin pulsar Stop o Start. La música de origen, la cámara, el perfil y el controlador multimedia se conservan; puede haber un breve corte mientras se abre la nueva salida. Si no funciona, se intenta recuperar el modo anterior. La selección se guarda.
2. En el mezclador de Windows, dirige el reproductor a un dispositivo de reproducción disponible. Desde v0.23.4, WASAPI convierte automáticamente la frecuencia de captura a 48 kHz para el motor espacial. Esto permite usar dispositivos configurados a 96 o 192 kHz si su controlador admite la conversión en modo compartido. Puedes usar una salida virtual, como **Steam Streaming Speakers**, o una salida física que tengas libre, como **Realtek Digital Output (S/PDIF)**, si Windows la muestra activa y admite captura WASAPI loopback. Deja el audio del juego en tu salida habitual.
3. En **Audio → Capture from**, selecciona el mismo dispositivo al que enviaste el reproductor. En **Headphones / output**, elige tus auriculares u otra salida física distinta del dispositivo de captura. Pulsa **Start**.
4. Debajo de **Unused presets**, en **Profile selection**, elige **Choose manually** (predeterminado) para mantener el perfil que selecciones en **Layout → Preset** o en el árbol, incluso al cambiar de vehículo o cerrar el juego. **Select automatically by current vehicle** vuelve a seguir el vehículo de ETS2/ATS. El modo y el último perfil manual se conservan entre sesiones. **Volume** llega al 1000%. Empieza al 100% si antes usabas un valor alto para compensar el nivel de versiones anteriores. A niveles altos, los picos pueden saturar.

La edición beta incluye el motor y los plugins del juego. El controlador SysVAD experimental queda en el código fuente. Los perfiles 5.1 y 7.1 admiten canales discretos cuando la fuente y el dispositivo de captura los entregan.

## Mientras juegas

- **Atajos de volumen.** Configura Volume Up, Volume Down y Mute en Controls. El volumen cambia en pasos de 10 puntos y un aviso muestra el nivel o «Silenciado» incluso con la aplicación en la bandeja. En el juego, usa modo ventana sin bordes si la pantalla completa exclusiva oculta el aviso.

- **Cámara exterior.** La música pierde nivel con la distancia y queda inaudible a partir de 40 m. En los autobuses de Coaches, la distancia exterior se mide desde la carrocería y las bocinas se distribuyen a lo largo del salón. Si tu versión del juego deja de entregar la cámara, **Adjusted Telemetry** permite seguir el giro de la cabeza dentro de la cabina.
- **Electrónica.** En **Pause player on electrics off**, elige Spotify o VLC. La pausa depende de que el reproductor exponga una sesión multimedia compatible en Windows.
- **Segundo plano.** La X oculta la ventana. Reábrela desde el icono de la bandeja junto al reloj, o usa **clic derecho → Salir** para detener el motor.
- **Perfiles propios.** Usa **File → Import → Preset files** para importar JSON de Trucker AUX, o **Data from older version** para migrar ajustes y perfiles de la edición ZIP.

## Compilar

En Windows, instala Visual Studio 2022 con las herramientas de C++, Windows SDK, CMake, Python 3, Node.js y vcpkg. Define `VCPKG_INSTALLATION_ROOT` apuntando a vcpkg. Para compilar y empaquetar ambos motores, desde la raíz:

```powershell
& "$env:VCPKG_INSTALLATION_ROOT/vcpkg.exe" install libmysofa:x64-windows-static-md
$root = "$env:VCPKG_INSTALLATION_ROOT/installed/x64-windows-static-md"
$sofa = Get-ChildItem "$root/share" -Recurse -File -Filter MIT_KEMAR_normal_pinna.sofa | Select-Object -First 1
cmake -S . -B build -G "Visual Studio 17 2022" -A x64 -DTAS_BUILD_WINDOWS_BINAURAL=ON "-DCMAKE_TOOLCHAIN_FILE=$env:VCPKG_INSTALLATION_ROOT/scripts/buildsystems/vcpkg.cmake" -DVCPKG_TARGET_TRIPLET=x64-windows-static-md "-DTAS_WINDOWS_SOFA=$($sofa.FullName)"
cmake --build build --config Release
python tools/make-demo-wav.py
python tools/make-channel-identity.py
ctest --test-dir build -C Release --output-on-failure
New-Item -ItemType Directory -Force bin-x64
Copy-Item build/Release/tas_spatial.exe, build/Release/tas_media_control.exe bin-x64/
Copy-Item $sofa.FullName bin-x64/default.sofa
Copy-Item "$root/share/libmysofa/copyright" bin-x64/LICENSE-libmysofa.txt
Copy-Item "$root/share/zlib/copyright" bin-x64/LICENSE-zlib.txt
cd desktop
npm ci
npm test
npm run dist
```

Los WAV de diagnóstico se generan con los dos scripts de Python del ejemplo.

Para recompilar el plugin de cámara, inicializa el submódulo con `git submodule update --init` y ejecuta `native/camera-plugin/build.cmd`.

Para compilar el instalador con NSIS, usa `python desktop/installer/build.py <carpeta-win-unpacked> <ruta-del-instalador.exe>` desde la raíz. Más información en la [guía de perfiles](docs/PERFILES_CABINA.md) y el [historial de cambios](CHANGELOG.md). Para el EXE portátil, ejecuta el mismo comando con `--portable`.

## Licencia

El código de TruckAudioSim se publica bajo [MIT](LICENSE). La interfaz y el editor se basan en Trucker AUX de SergeyDoes, también bajo MIT. Los componentes de terceros conservan sus avisos y licencias, incluida [MS-PL](driver/sysvad/LICENSE-MS-PL.txt) para SysVAD. Consulta [los créditos](ATTRIBUTION.md).
