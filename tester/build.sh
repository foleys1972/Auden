#!/bin/bash
# Build script for EnterpriseUC UC Load Test Platform (Linux/macOS)
# Usage: ./build.sh [Release|Debug]

CONFIGURATION=${1:-Release}

echo "Building EnterpriseUC UC Load Test Platform..."
echo "Configuration: $CONFIGURATION"

# Check if .NET 8 SDK is installed
if ! command -v dotnet &> /dev/null; then
    echo "ERROR: .NET SDK not found. Please install .NET 8 SDK."
    exit 1
fi

DOTNET_VERSION=$(dotnet --version)
echo "Using .NET SDK: $DOTNET_VERSION"

# Restore packages
echo ""
echo "Restoring NuGet packages..."
dotnet restore EnterpriseUC.LoadTest.sln
if [ $? -ne 0 ]; then
    echo "ERROR: Package restore failed."
    exit 1
fi

# Build solution
echo ""
echo "Building solution..."
dotnet build EnterpriseUC.LoadTest.sln -c $CONFIGURATION --no-restore
if [ $? -ne 0 ]; then
    echo "ERROR: Build failed."
    exit 1
fi

# Detect OS and architecture
OS=$(uname -s)
ARCH=$(uname -m)

if [ "$OS" = "Linux" ]; then
    if [ "$ARCH" = "x86_64" ]; then
        RID="linux-x64"
    elif [ "$ARCH" = "aarch64" ]; then
        RID="linux-arm64"
    else
        RID="linux-x64"
    fi
elif [ "$OS" = "Darwin" ]; then
    if [ "$ARCH" = "arm64" ]; then
        RID="osx-arm64"
    else
        RID="osx-x64"
    fi
else
    RID="linux-x64"
fi

# Publish GUI application as single file
echo ""
echo "Publishing GUI application for $RID..."
dotnet publish src/EnterpriseUC.LoadTest.GUI/EnterpriseUC.LoadTest.GUI.csproj \
    -c $CONFIGURATION \
    -r $RID \
    --self-contained true \
    -p:PublishSingleFile=true \
    -p:IncludeNativeLibrariesForSelfExtract=true \
    -o "publish/$RID"

echo ""
echo "Build completed successfully!"
echo "Output directory: publish/$RID"

