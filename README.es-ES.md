# oh-my-agent-platform

> Documentación en中文: [README.zh-CN.md](./README.zh-CN.md)

Una plataforma multiusuario auto-alojable para ejecutar **agentes de codificación** en contenedores aislados. Cada usuario obtiene su propio contenedor persistente; dentro de este, las sesiones del agente se ejecutan como procesos de tiempo de ejecución (runtime) de corta duración. La plataforma se comunica con dichos runtimes a través de un puente de transporte ligero; **no contiene código del agente**, solo la infraestructura.

Se complementa con [oh-my-agent-core](https://github.com/77zane/oh-my-agent-core) (uno de los runtimes compatibles), pero está totalmente desacoplada de él: el repositorio de la plataforma tiene cero código fuente de agent-core; la imagen del contenedor lo construye desde su propio repositorio de GitHub, exactamente igual que instala `pi` desde npm.

## Recorrido por la plataforma

Las capturas de pantalla a continuación muestran la interfaz de usuario de la plataforma y el ciclo de vida completo de una Skill: instalar una Skill dentro de un espacio de trabajo aislado, invocarla para una tarea real y seguir al agente hasta obtener un resultado exitoso.

### 1. Instalar una Skill

![Install a Skill in the Agent Platform workspace](./docs/images/platform-skill-install.png)

### 2. Invocar la Skill para una tarea real

![Invoke the installed Skill and follow its execution](./docs/images/platform-skill-execution.png)

### 3. Completar la tarea

![Skill execution completes successfully](./docs/images/platform-skill-result.png)

## Arquitectura

Tres niveles, cada uno ignorante de los detalles internos de la capa inferior:

```
Web UI (React)  ──►  Capa de Driver (dialecto por runtime → interfaz unificada)
       │                         sin código específico de runtime en la UI
Platform backend (Hono)  ──►  auth · un contenedor Docker por usuario · proxy wildcard
       │  HTTP  ══════════════ límite del contenedor ══════════════
Runtime Host (en contenedor)  ──►  puente de paso (passthrough) · pool de procesos · SSE replay · Files API
       │  stdio (NDJSON)
Runtime processes  ──►  uno por sesión:  agent-core  ·  pi
```

- **Capa de Driver** (`packages/web/src/drivers`) normaliza el dialecto de cada runtime (eventos, historial, configuración) en una interfaz `RuntimeDriver` + una unión `DriverEvent`, de modo que la interfaz de chat sea agnóstica al runtime. Añadir un runtime = un nuevo archivo de driver; la UI no cambia.
- **Runtime Host** (`packages/runtime-host`) se ejecuta dentro del contenedor y expone un puente de paso (`/bridge/proc/:key/{ensure,call,events}`) que convierte el stdio del runtime en HTTP+SSE, además de una Files API para el volumen. Está integrado en la imagen del contenedor, no se ejecuta en el host.
- **Runtimes** se generan como un proceso por sesión. Actualmente `agent-core` y `pi`.

Modelo de información de tres niveles: **Runtime → Workspace → Session**. Un espacio de trabajo (Workspace) vincula un tipo de runtime y contiene las credenciales del modelo compartidas; sus sesiones las heredan.

## Estructura del monorepo

```
packages/
├── web/           React UI + capa de drivers (drivers/{pi,agent-core}.ts, shared.ts)
├── api/           Backend Hono: auth, ciclo de vida de Docker, proxy wildcard, registro de consola
├── client/        SDK de la plataforma tipado
└── runtime-host/  Host en contenedor + puente de paso + Files API + Dockerfile
    └── docs/      contrato del runtime, guía de consumo, diseño del canal de comandos
```

## Inicio rápido

```bash
npm install

# Construir la imagen del contenedor (clona agent-core desde GitHub, instala pi desde npm)
npm run image                       # docker build ... -t agent-core:dev packages/runtime-host

npm run dev                         # inicia web (5173) + api
# El puerto de la API es configurable; si el 4000 está ocupado: PORT=4100 API_PORT=4100 npm run dev
```

Abre http://127.0.0.1:5173 , regístrate, elige un runtime → crea un Workspace → crea una Session → haz clic en el engranaje para configurar el modelo (baseURL / apiKey / model, por workspace) → chatea.

Requisitos: Node 20+, Docker (Desktop) ejecutándose.

## Comandos comunes

```bash
npm run check          # verificación de tipos en todos los workspaces
npm run image          # (re)construir la imagen del contenedor del runtime
npm run test:e2e       # Playwright end-to-end
docker ps              # contenedores de runtime de usuario
```

## Licencia

[MIT](./LICENSE)
