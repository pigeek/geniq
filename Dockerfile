# The web app: a static Vite build with the generator inside, served by nginx. Nothing runs on the
# server. The Python backend (backend/) and the Rust receiver (rx/) are not included.
#
#   docker build -t geniq-ui .
#   docker run -d --name geniq-ui -p 5173:80 geniq-ui   # → http://localhost:5173

# The version is the one in rust-toolchain.toml.
FROM rust:1.97.1-slim AS generator
WORKDIR /app/tx
RUN rustup target add wasm32-unknown-unknown
COPY rx/src/ldpc_tables.rs rx/src/polar_tables.rs /app/rx/src/
COPY tx ./
RUN cargo build --release --locked --lib --target wasm32-unknown-unknown

FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY index.html vite.config.ts tsconfig.json tsconfig.app.json tsconfig.node.json ./
COPY public ./public
COPY src ./src
COPY --from=generator /app/tx/target/wasm32-unknown-unknown/release/geniq_tx.wasm ./src/generator/
# Not `npm run build`, which would build the generator again.
RUN npx tsc -b && npx vite build

FROM nginx:alpine
COPY --from=build /app/dist /usr/share/nginx/html
EXPOSE 80
