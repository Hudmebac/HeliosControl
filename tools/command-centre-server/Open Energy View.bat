@echo off
rem Open the energy service's status page as an app-style window, no title bar
rem or tabs - the closest thing to a side tab without touching the app itself.
rem
rem   Open Energy View.bat <token> [host:port]
rem
rem The token is the one the energy service printed, or the one stored in
rem  Command Centre's vault. The default host:port matches energy-server's :8484.

setlocal EnableExtensions
set "TOKEN=%~1"
set "BASE=%~2"
if "%BASE%"=="" set "BASE=127.0.0.1:8484"

if "%TOKEN%"=="" (
  echo.
  echo   Usage: "%~nx0" ^<token^> [host:port]
  echo.
  echo   The token is printed by the energy service when it starts, and is
  echo   the same one Helios Control is given.
  echo.
  pause
  exit /b 1
)

set "URL=http://%BASE%/view?token=%TOKEN%"

rem Edge ships with Windows 10/11. --app gives a frameless window for one page.
where msedge >nul 2>&1
if not errorlevel 1 (
  start "" msedge --app="%URL%" --window-size=420,780
  exit /b 0
)

if exist "%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe" (
  start "" "%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe" --app="%URL%" --window-size=420,780
  exit /b 0
)

rem No Edge: fall back to whatever the default browser is.
start "" "%URL%"
exit /b 0
