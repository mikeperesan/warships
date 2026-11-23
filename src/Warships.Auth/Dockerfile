# Build stage: restore packages and publish with the full .NET SDK.
FROM mcr.microsoft.com/dotnet/sdk:10.0 AS build
WORKDIR /src
COPY Warships.Auth.csproj ./
RUN dotnet restore
COPY . ./
RUN dotnet publish -c Release -o /app --no-restore

# Run stage: only the ASP.NET Core runtime. Listens on port 8080 by default.
FROM mcr.microsoft.com/dotnet/aspnet:10.0
WORKDIR /app
# Folders for the key volumes, owned by the non-root user so it can write keys there.
RUN mkdir -p /keys/private /keys/public && chown $APP_UID /keys/private /keys/public
COPY --from=build /app ./
EXPOSE 8080
# Run as the image's built-in non-root user.
USER $APP_UID
ENTRYPOINT ["dotnet", "Warships.Auth.dll"]
