@echo off
rem  autoresume  -  open the career-ops dashboard from any terminal.
rem  Already running: opens a new signed-in tab. Not running: starts Docker, the database, the agent and the
rem  dashboard (npm start), which opens the browser itself when it is ready. Extra arguments go to npm start.
setlocal
pushd "%~dp0.." || exit /b 1
if "%WEB_PORT%"=="" set "WEB_PORT=3000"
powershell -NoProfile -Command "try { $c = New-Object Net.Sockets.TcpClient; $c.Connect('127.0.0.1', %WEB_PORT%); $c.Close(); exit 0 } catch { exit 1 }"
if %errorlevel%==0 (
  echo Dashboard is already running. Opening it...
  node scripts\dashboard-login.mjs
) else (
  call npm start -- %*
)
popd
endlocal
