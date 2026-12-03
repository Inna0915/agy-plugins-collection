@echo off
setlocal DisableDelayedExpansion

set "SERVER=%~dp0..\mcp\server.mjs"
set "NODE_PROBE=const [a,b]=process.versions.node.split('.').map(Number),ok=a===22?Math.sign(b-12.5)===1:Math.sign(a-22.5)===1;process.exit(ok?(typeof require('node:sqlite').DatabaseSync==='function'?0:1):1)"
set "_APT_WIN_BIN="
set "_APT_WIN_MODE="

for /f "delims=" %%N in ('where node 2^>nul') do (
  set "_APT_CAND=%%N"
  call :probe_cand exe
  if defined _APT_WIN_BIN goto :run_selected
)

call :try_env_rel ANTIGRAVITY_USER_DATA_DIR "\bin\agy-node.exe" exe
if defined _APT_WIN_BIN goto :run_selected
call :try_env_rel ANTIGRAVITY_USER_DATA_DIR "\bin\agy-node.cmd" cmd
if defined _APT_WIN_BIN goto :run_selected
call :try_env_rel APPDATA "\Antigravity\bin\agy-node.exe" exe
if defined _APT_WIN_BIN goto :run_selected
call :try_env_rel APPDATA "\Antigravity\bin\agy-node.cmd" cmd
if defined _APT_WIN_BIN goto :run_selected

call :try_env_rel LOCALAPPDATA "\Programs\antigravity\Antigravity.exe" electron
if defined _APT_WIN_BIN goto :run_selected
call :try_env_rel ProgramFiles "\Antigravity\Antigravity.exe" electron
if defined _APT_WIN_BIN goto :run_selected

>&2 echo [apt mcp] ERROR: No Node.js ^>= 22.13 with node:sqlite or agy-node found.
exit /b 1

:run_selected
if "%_APT_WIN_MODE%"=="cmd" (
  call "%_APT_WIN_BIN%" "%SERVER%" %*
  exit /b %errorlevel%
)
if "%_APT_WIN_MODE%"=="electron" (
  set "ELECTRON_RUN_AS_NODE=1"
  "%_APT_WIN_BIN%" "%SERVER%" %*
  exit /b %errorlevel%
)
"%_APT_WIN_BIN%" "%SERVER%" %*
exit /b %errorlevel%

:try_env_rel
if not defined %~1 exit /b 1
setlocal EnableDelayedExpansion
set "_APT_ENV=!%~1!"
set _APT_NOQ=!_APT_ENV:"=!
if not "!_APT_NOQ!"=="!_APT_ENV!" (endlocal & exit /b 1)
set "_APT_CAND=!_APT_ENV!%~2"
endlocal & set "_APT_CAND=%_APT_CAND%"
call :probe_cand %~3
exit /b %errorlevel%

:probe_cand
if not defined _APT_CAND exit /b 1
setlocal EnableDelayedExpansion
set _APT_NOQ=!_APT_CAND:"=!
if not "!_APT_NOQ!"=="!_APT_CAND!" (endlocal & exit /b 1)
endlocal
if not exist "%_APT_CAND%" exit /b 1
set "_APT_CAND_EXT="
for %%X in ("%_APT_CAND%") do set "_APT_CAND_EXT=%%~xX"
if "%_APT_CAND_EXT%"=="" exit /b 1
if "%~1"=="electron" (
  set "ELECTRON_RUN_AS_NODE=1"
  "%_APT_CAND%" -e "%NODE_PROBE%" <nul >nul 2>nul
  if not errorlevel 1 (
    set "_APT_WIN_BIN=%_APT_CAND%"
    set "_APT_WIN_MODE=electron"
    exit /b 0
  )
  set "ELECTRON_RUN_AS_NODE="
  exit /b 1
)
if /i "%_APT_CAND_EXT%"==".cmd" goto :probe_cmd_shim
if /i "%_APT_CAND_EXT%"==".bat" goto :probe_cmd_shim
if "%~1"=="cmd" exit /b 1
"%_APT_CAND%" -e "%NODE_PROBE%" <nul >nul 2>nul
if not errorlevel 1 (
  set "_APT_WIN_BIN=%_APT_CAND%"
  set "_APT_WIN_MODE=exe"
  exit /b 0
)
exit /b 1

:probe_cmd_shim
setlocal EnableDelayedExpansion
set _APT_NOP=!_APT_CAND:%%=!
if not "!_APT_NOP!"=="!_APT_CAND!" (endlocal & exit /b 1)
endlocal
call "%_APT_CAND%" -e "%NODE_PROBE%" <nul >nul 2>nul
if not errorlevel 1 (
  set "_APT_WIN_BIN=%_APT_CAND%"
  set "_APT_WIN_MODE=cmd"
  exit /b 0
)
exit /b 1
