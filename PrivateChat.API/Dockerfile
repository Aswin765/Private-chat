# Build & run the PrivateChat API (used by Render's free Docker web service).
FROM mcr.microsoft.com/dotnet/sdk:10.0 AS build
WORKDIR /src
COPY PrivateChat.API.csproj .
RUN dotnet restore -r linux-x64 -p:PublishReadyToRun=true
COPY . .
# ReadyToRun = precompiled code: much faster start-up and first requests on Render's small free CPU.
RUN dotnet publish -c Release -r linux-x64 --self-contained false -p:PublishReadyToRun=true -o /app --no-restore

FROM mcr.microsoft.com/dotnet/aspnet:10.0
WORKDIR /app
COPY --from=build /app .
ENV ASPNETCORE_HTTP_PORTS=8080 \
    ASPNETCORE_ENVIRONMENT=Production \
    DOTNET_gcServer=0 \
    DOTNET_TieredPGO=0
EXPOSE 8080
# run as the image's built-in non-root user
USER $APP_UID
ENTRYPOINT ["dotnet", "PrivateChat.API.dll"]
