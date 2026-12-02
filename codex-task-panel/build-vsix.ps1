$ErrorActionPreference = "Stop"

$pkg = Get-Content -LiteralPath (Join-Path $PSScriptRoot "package.json") -Raw -Encoding utf8 | ConvertFrom-Json
$vsixPath = Join-Path $PSScriptRoot "$($pkg.name)-$($pkg.version).vsix"
$tempPath = "$vsixPath.tmp"
$files = @(
  "package.json", "extension.js", "agent-integration.js", "chat.js", "chat.html", "conversation.js", "parent-conversations.js", "task-tree.js", "icon.svg", "README.md", "LICENSE",
  "vendor/markdown-it.min.js", "vendor/markdown-it.LICENSE", "scripts/invoke_codex.ps1", "scripts/panel-bridge.ps1",
  "scripts/reply.ps1", "scripts/task-card/task-card.cjs"
)
$contentTypes = @'
<?xml version="1.0" encoding="utf-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="json" ContentType="application/json"/>
  <Default Extension="js" ContentType="application/javascript"/>
  <Default Extension="cjs" ContentType="application/javascript"/>
  <Default Extension="svg" ContentType="image/svg+xml"/>
  <Default Extension="ps1" ContentType="text/plain"/>
  <Default Extension="LICENSE" ContentType="text/plain"/>
  <Default Extension="html" ContentType="text/html"/>
  <Default Extension="md" ContentType="text/markdown"/>
  <Default Extension="vsixmanifest" ContentType="text/xml"/>
</Types>
'@
foreach ($name in $files) {
  if (![IO.Path]::GetExtension($name)) {
    $part = [Security.SecurityElement]::Escape("/extension/$name")
    $contentTypes = $contentTypes.Replace('</Types>', "<Override PartName=""$part"" ContentType=""text/plain""/></Types>")
  }
}
$manifest = @"
<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011">
  <Metadata>
    <Identity Language="zh-CN" Id="$($pkg.name)" Version="$($pkg.version)" Publisher="$($pkg.publisher)"/>
    <DisplayName>$([Security.SecurityElement]::Escape($pkg.displayName))</DisplayName>
    <Description xml:space="preserve">$([Security.SecurityElement]::Escape($pkg.description))</Description>
    <Tags>antigravity,codex,subagents</Tags><Categories>Other</Categories>
    <Properties>
      <Property Id="Microsoft.VisualStudio.Code.Engine" Value="$($pkg.engines.vscode)"/>
      <Property Id="Microsoft.VisualStudio.Code.ExtensionKind" Value="ui"/>
    </Properties>
  </Metadata>
  <Installation><InstallationTarget Id="Microsoft.VisualStudio.Code"/></Installation>
  <Dependencies/>
  <Assets>
    <Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true"/>
    <Asset Type="Microsoft.VisualStudio.Services.Content.Details" Path="extension/README.md" Addressable="true"/>
  </Assets>
</PackageManifest>
"@
Add-Type -AssemblyName System.IO.Compression.FileSystem
function Add-TextEntry($zip, $name, $text) {
  $writer = [IO.StreamWriter]::new($zip.CreateEntry($name).Open(), [Text.UTF8Encoding]::new($false))
  try { $writer.Write($text) } finally { $writer.Dispose() }
}
try {
  $file = [IO.File]::Create($tempPath)
  try {
    $zip = [IO.Compression.ZipArchive]::new($file, [IO.Compression.ZipArchiveMode]::Create)
    try {
      Add-TextEntry $zip "[Content_Types].xml" $contentTypes
      Add-TextEntry $zip "extension.vsixmanifest" $manifest
      foreach ($name in $files) {
        [IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, (Join-Path $PSScriptRoot $name), "extension/$name") | Out-Null
      }
    } finally { $zip.Dispose() }
  } finally { $file.Dispose() }
  $archive = [IO.Compression.ZipFile]::OpenRead($tempPath)
  try {
    $expected = @("[Content_Types].xml", "extension.vsixmanifest") + @($files | ForEach-Object { "extension/$_" })
    if (Compare-Object $expected $archive.Entries.FullName) { throw "Unexpected VSIX contents" }
  } finally { $archive.Dispose() }
  Move-Item -LiteralPath $tempPath -Destination $vsixPath -Force
} finally {
  if (Test-Path -LiteralPath $tempPath) { Remove-Item -LiteralPath $tempPath }
}
Get-ChildItem -LiteralPath $PSScriptRoot -File -Filter "$($pkg.name)-*.vsix" |
  Where-Object FullName -ne $vsixPath | ForEach-Object { Remove-Item -LiteralPath $_.FullName }
Write-Output "BUILT_VSIX=$vsixPath"
