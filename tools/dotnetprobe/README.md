# .NET probe

Simple executable that checks the installed .NET version of the host system.

## Usage

`dotnetprobe <version>`

Example:

`dotnetprobe 10` will check if the user has installed .NET 10 or higher.

## Building

Linux-only build:

```
dotnet publish -r linux-x64 -o out
```

Output can be found in `out` directory after publishing.

Valid runtime identifier:

- Linux: `linux-x64`
