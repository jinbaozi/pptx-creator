param([Parameter(Mandatory=$true)][string]$Pptx, [Parameter(Mandatory=$true)][string]$Output, [int]$Width=1280, [int]$Height=0)
$ErrorActionPreference = 'Stop'
if ($Width -le 0 -or $Height -lt 0) { throw 'Export dimensions must be positive' }
$source = (Resolve-Path $Pptx).Path
if (Test-Path $Output) { throw 'Output directory must not exist' }
New-Item -ItemType Directory -Path $Output | Out-Null
$outputPath = (Resolve-Path $Output).Path
$ppt = New-Object -ComObject PowerPoint.Application
$presentation = $null
try {
  $presentation = $ppt.Presentations.Open($source, $true, $false, $false)
  if ($Height -eq 0) { $Height = [Math]::Max(1, [Math]::Round($Width * $presentation.PageSetup.SlideHeight / $presentation.PageSetup.SlideWidth)) }
  $pages = @()
  for ($i=1; $i -le $presentation.Slides.Count; $i++) {
    $name = 'slide-{0:D3}.png' -f $i
    $path = Join-Path $outputPath $name
    $presentation.Slides.Item($i).Export($path, 'PNG', $Width, $Height)
    $pages += @{index=$i;path=$name;width=$Width;height=$Height;sha256=(Get-FileHash $path -Algorithm SHA256).Hash.ToLower()}
  }
  $fontRoots = @("$env:WINDIR\Fonts", "$env:LOCALAPPDATA\Microsoft\Windows\Fonts") | Where-Object {Test-Path $_}
  $fonts = @(Get-ChildItem $fontRoots -File | Where-Object {$_.Extension -in '.ttf','.otf','.ttc','.otc'} | ForEach-Object { @{name=$_.Name;sha256=(Get-FileHash $_.FullName -Algorithm SHA256).Hash.ToLower()} })
  $record = @{version='1.0.0';target='powerpoint';pptxSha256=(Get-FileHash $source -Algorithm SHA256).Hash.ToLower();applicationVersion=[string]$ppt.Version;exportMethod='PowerPoint.Slide.Export';exportedAt=[DateTime]::UtcNow.ToString('o');fonts=$fonts;exportSize=@{width=$Width;height=$Height};slideSizeEmu=@{width=[Math]::Round($presentation.PageSetup.SlideWidth*12700);height=[Math]::Round($presentation.PageSetup.SlideHeight*12700)};pages=$pages;editValidation=@{status='not-performed'}}
  $record | ConvertTo-Json -Depth 8 | Set-Content (Join-Path $outputPath 'office-evidence.json') -Encoding utf8
} finally {
  if ($presentation) { $presentation.Close() }
  $ppt.Quit()
}
