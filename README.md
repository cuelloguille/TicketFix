# Control de Armado

Aplicación inicial para registrar escaneos de productos con lector USB, identificar al trabajador por usuario/contraseña elegir la sucursal y guardar cada escaneo en la planilla de Google "Picking por eventos".

## Requisitos
- Windows 10
- Node.js y npm
- MySQL en la PC principal

## 1. Base de datos
En MySQL Workbench o consola MySQL, ejecutar `database.sql`.

## 2. Backend
Abrir PowerShell en `backend` y ejecutar:

```powershell
npm install
Copy-Item .env.example .env
```
Editar `.env` con los datos de MySQL. Luego:

```powershell
npm run seed
npm run dev
```

Servidor: http://localhost:4000
Usuario administrador inicial: `admin` / `Cambiar123!`

## 3. Frontend
En otra ventana de PowerShell, abrir `frontend` y ejecutar:

```powershell
npm install
npm run dev -- --host 0.0.0.0
```
Abrir http://localhost:5173

Para acceder desde las otras PCs, usar la IP local de la PC principal, por ejemplo `http://192.168.1.50:5173`.

## 4. Conexión con la planilla de Google
1. En la planilla: Extensiones > Apps Script. Crear un archivo nuevo (+ > Secuencia de comandos) llamado `api_tickeo` y pegar `apps-script/api_tickeo.gs`. No borrar el script existente.
2. Configuración del proyecto > Propiedades de la secuencia de comandos: agregar `API_TOKEN` con una clave larga.
3. Implementar > Nueva implementación > Aplicación web. Ejecutar como: yo. Acceso: cualquier persona. Copiar la URL terminada en `/exec`.
4. En Render (backend), agregar las variables `SHEETS_WEBAPP_URL` (esa URL) y `SHEETS_TOKEN` (la misma clave).
5. En la hoja Config, el nombre (o código) de cada operario tiene que coincidir con el nombre completo (o usuario) de la app.

Las columnas nuevas de MySQL se crean solas al arrancar. Si se cambia `api_tickeo.gs`, hay que publicar una versión nueva de la implementación.

## Importante
- Cambiar la contraseña inicial del administrador.
- Permitir Node.js en el Firewall de Windows para la red privada.
- Este es un prototipo funcional inicial. Antes de uso productivo hay que configurar copias de seguridad y ejecutar servicios al iniciar Windows.
- El lector USB normalmente funciona como teclado: al escanear escribe el código en el campo enfocado y suele enviar Enter. Si el lector no envía Enter, se puede activar el registro con un botón.
