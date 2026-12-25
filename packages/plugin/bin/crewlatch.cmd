@rem SPDX-License-Identifier: Apache-2.0
@rem From the PATH alone: for a bare name, cmd looks in the current folder first, which is somebody's repo.
@for %%N in (node.exe) do @"%%~$PATH:N" "%~dp0..\dist\cli.js" %*
