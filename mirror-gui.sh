#!/bin/bash

# Application starter script for mirror-gui using pre-built images from Quay.io
# Automatically detects architecture and uses the appropriate image

set -e

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "${SCRIPT_DIR}"

# Configuration
if [ -n "${IMAGE_NAME:-}" ]; then
    IMAGE_NAME_WAS_SET="true"
else
    IMAGE_NAME_WAS_SET="false"
    IMAGE_NAME="registry.ci.openshift.org/ocp/5.0:mirror-gui"
fi
CONTAINER_NAME="mirror-gui"
DEFAULT_WEB_PORT="3000"
CONTAINER_PORT="3001"
DATA_DIR="data"
CACHE_DIR="${CACHE_DIR:-}"

if [ -n "${WEB_PORT:-}" ]; then
    WEB_PORT_WAS_SET="true"
else
    WEB_PORT_WAS_SET="false"
    WEB_PORT="$DEFAULT_WEB_PORT"
fi

# Host publish address. This machine only is the supported deployment.
# 0.0.0.0 is an explicit, unsupported override for users who intentionally share the port.
WEB_BIND_HOST="${WEB_BIND_HOST:-127.0.0.1}"

# Colors for output
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
NC='\033[0m' # No Color

# Print functions
print_status() {
    echo -e "${BLUE}[INFO]${NC} $1"
}

print_success() {
    echo -e "${GREEN}[SUCCESS]${NC} $1"
}

print_warning() {
    echo -e "${YELLOW}[WARNING]${NC} $1"
}

print_error() {
    echo -e "${RED}[ERROR]${NC} $1"
}

# Detect system architecture
detect_architecture() {
    SYSTEM_ARCH=$(uname -m)
    case $SYSTEM_ARCH in
        x86_64)
            ARCH="amd64"
            ARCH_NAME="AMD64 (x86_64)"
            ;;
        aarch64|arm64)
            ARCH="arm64"
            ARCH_NAME="ARM64 (aarch64)"
            ;;
        *)
            ARCH="amd64"  # Default to amd64 for unsupported architectures
            ARCH_NAME="$SYSTEM_ARCH (falling back to amd64)"
            print_warning "Architecture $SYSTEM_ARCH not directly supported, using amd64"
            ;;
    esac
    print_status "Detected architecture: $ARCH_NAME"
}

# Check container runtime
check_container_runtime() {
    if command -v podman &> /dev/null && podman info &> /dev/null; then
        CONTAINER_ENGINE="podman"
        print_success "Using Podman as container runtime"
    else
        print_error "Podman is not available or running."
        print_error "Please install Podman and try again."
        exit 1
    fi
    
    if ! $CONTAINER_ENGINE info &> /dev/null; then
        print_error "$CONTAINER_ENGINE is not running or you don't have permission to use it."
        print_error "Please start $CONTAINER_ENGINE and ensure you have proper permissions."
        exit 1
    fi
    
    print_success "$CONTAINER_ENGINE is available and running"
}

port_is_in_use() {
    local port="$1"

    if command -v lsof >/dev/null 2>&1; then
        lsof -nP -iTCP:"$port" -sTCP:LISTEN >/dev/null 2>&1
        return $?
    fi

    if command -v nc >/dev/null 2>&1; then
        nc -z 127.0.0.1 "$port" >/dev/null 2>&1
        return $?
    fi

    return 1
}

find_available_port() {
    local candidate_port="$1"

    while port_is_in_use "$candidate_port"; do
        candidate_port=$((candidate_port + 1))

        if [ "$candidate_port" -gt 65535 ]; then
            return 1
        fi
    done

    echo "$candidate_port"
}

image_ref_has_tag_or_digest() {
    local image_ref="$1"
    local last_path_component="${image_ref##*/}"

    if [[ "$image_ref" == *"@"* ]]; then
        return 0
    fi

    [[ "$last_path_component" == *":"* ]]
}

resolve_image_tag() {
    if image_ref_has_tag_or_digest "$IMAGE_NAME"; then
        echo "$IMAGE_NAME"
        return 0
    fi

    if [ "$IMAGE_NAME_WAS_SET" = "true" ] && $CONTAINER_ENGINE image exists "${IMAGE_NAME}:latest" 2>/dev/null; then
        echo "${IMAGE_NAME}:latest"
        return 0
    fi

    echo "${IMAGE_NAME}:latest-${ARCH}"
}

# Rewrites a proxy URL whose host is exactly localhost or 127.0.0.1 to host.containers.internal.
# Credentials, port, path and every other host are left untouched.
rewrite_loopback_proxy_url() {
    local url="$1"
    local scheme="" rest authority path userinfo="" hostport host port

    if [[ "$url" == *"://"* ]]; then
        scheme="${url%%://*}://"
        rest="${url#*://}"
    else
        rest="$url"
    fi
    authority="${rest%%/*}"
    path="${rest:${#authority}}"
    if [[ "$authority" == *"@"* ]]; then
        userinfo="${authority%@*}@"
        hostport="${authority##*@}"
    else
        hostport="$authority"
    fi
    host="${hostport%%:*}"
    port="${hostport:${#host}}"

    case "$host" in
        localhost|127.0.0.1) host="host.containers.internal" ;;
    esac
    echo "${scheme}${userinfo}${host}${port}${path}"
}

ensure_available_web_port() {
    if ! port_is_in_use "$WEB_PORT"; then
        return 0
    fi

    if [ "$WEB_PORT_WAS_SET" = "true" ]; then
        print_error "Requested WEB_PORT $WEB_PORT is already in use"
        print_error "Choose another port, for example: WEB_PORT=3002 ./mirror-gui.sh"
        exit 1
    fi

    local replacement_port
    replacement_port="$(find_available_port "$((WEB_PORT + 1))")" || {
        print_error "Unable to find a free host port for the web UI"
        exit 1
    }

    print_warning "Host port $WEB_PORT is already in use. Using port $replacement_port instead."
    WEB_PORT="$replacement_port"
}

get_running_web_port() {
    if ! is_container_running; then
        return 1
    fi

    local published_port
    published_port="$($CONTAINER_ENGINE port "$CONTAINER_NAME" "$CONTAINER_PORT/tcp" 2>/dev/null | awk -F: 'NR==1 {print $NF}')"

    if [ -n "$published_port" ]; then
        echo "$published_port"
        return 0
    fi

    return 1
}

# Check if container is running
is_container_running() {
    $CONTAINER_ENGINE ps --format "table {{.Names}}" | grep -q "^${CONTAINER_NAME}$"
}

container_exists() {
    $CONTAINER_ENGINE ps -a --format "table {{.Names}}" | grep -q "^${CONTAINER_NAME}$"
}

# Stop container
stop_container() {
    print_status "Stopping container: $CONTAINER_NAME"
    
    # Try graceful stop first
    if $CONTAINER_ENGINE stop -t 30 $CONTAINER_NAME 2>/dev/null; then
        print_success "Container stopped gracefully"
    else
        # If graceful stop fails, try with shorter timeout and then force
        print_warning "Graceful stop failed, attempting force stop..."
        $CONTAINER_ENGINE stop -t 5 $CONTAINER_NAME 2>/dev/null || true
    fi
    
    # Remove container
    $CONTAINER_ENGINE rm $CONTAINER_NAME 2>/dev/null || true
    print_success "Container stopped and removed"
}

# Check pull secret
PULL_SECRET_AVAILABLE="false"
check_pull_secret() {
    local pull_secret_path="${SCRIPT_DIR}/pull-secret/pull-secret.json"

    if [ -s "${pull_secret_path}" ]; then
        PULL_SECRET_AVAILABLE="true"
        print_success "Found pull secret at ${pull_secret_path}"
        return 0
    fi

    print_warning "Pull secret not found at ${pull_secret_path}"
    print_warning "The app will start, but mirroring operations will not work without a pull secret."
    print_warning "You can provide one in Settings > Pull Secret, or download from:"
    print_warning "https://console.redhat.com/openshift/downloads#tool-pull-secret"
    PULL_SECRET_AVAILABLE="false"
}

# Create data directories and ensure they are writable by both the host user and the container (UID 1000)
create_data_directories() {
    print_status "Ensuring data directories exist..."

    # catalog-data and run are created here, not by the container, so they stay writable when
    # the container switches between UID 1001 and the keep-id host user (pull secret present).
    mkdir -p \
        "$DATA_DIR/configs" \
        "$DATA_DIR/operations" \
        "$DATA_DIR/logs" \
        "$DATA_DIR/cache" \
        "$DATA_DIR/mirrors/default" \
        "$DATA_DIR/catalog-data" \
        "$DATA_DIR/run" \
    2>/dev/null || {
        print_status "Fixing data/ permissions for directory creation..."
        find "$DATA_DIR" ! -type l ! -path "$DATA_DIR/pull-secret.json" -exec chmod 777 {} + 2>/dev/null || sudo find "$DATA_DIR" ! -type l ! -path "$DATA_DIR/pull-secret.json" -exec chmod 777 {} +
        mkdir -p \
            "$DATA_DIR/configs" \
            "$DATA_DIR/operations" \
            "$DATA_DIR/logs" \
            "$DATA_DIR/cache" \
            "$DATA_DIR/mirrors/default" \
            "$DATA_DIR/catalog-data" \
            "$DATA_DIR/run"
    }

    # Skip the saved pull secret so it is never world-readable, even until the chmod 600 below.
    find "$DATA_DIR" ! -type l ! -path "$DATA_DIR/pull-secret.json" -exec chmod 777 {} + 2>/dev/null || sudo find "$DATA_DIR" ! -type l ! -path "$DATA_DIR/pull-secret.json" -exec chmod 777 {} + 2>/dev/null || true
    # The server saves a pull secret entered in Settings here; keep it readable by its owner only.
    if [ -f "$DATA_DIR/pull-secret.json" ]; then
        chmod 600 "$DATA_DIR/pull-secret.json" 2>/dev/null || sudo chmod 600 "$DATA_DIR/pull-secret.json" 2>/dev/null || true
    fi
    print_success "Data directories are ready"
}

# Pull image
pull_image() {
    local image_tag
    image_tag="$(resolve_image_tag)"

    if [ "$IMAGE_NAME_WAS_SET" = "true" ] && $CONTAINER_ENGINE image exists "$image_tag" 2>/dev/null; then
        print_success "Using local image (IMAGE_NAME override), skipping pull"
        return 0
    fi

    print_status "Pulling image: $image_tag"
    
    $CONTAINER_ENGINE pull $image_tag
    
    if [ $? -eq 0 ]; then
        print_success "Image pulled successfully"
    else
        print_error "Failed to pull image. Please check your internet connection and Quay.io access."
        exit 1
    fi
}

# Run container
run_container() {
    local image_tag
    image_tag="$(resolve_image_tag)"

    local requested_port="$WEB_PORT"
    local bind_retry_limit=10
    local bind_attempt=1

    if [ "$WEB_BIND_HOST" != "127.0.0.1" ]; then
        print_warning "The web interface is reachable from other machines. Only access from this machine is supported."
        print_warning "The hostname in the browser must be listed in ALLOWED_HOSTS, or the UI returns 403."
    fi

    while [ "$bind_attempt" -le "$bind_retry_limit" ]; do
        local run_output

        print_status "Starting container: $CONTAINER_NAME"
        print_status "Image: $image_tag"
        print_status "Web UI: http://localhost:$WEB_PORT"
        print_status "API: http://localhost:$WEB_PORT/api"

        local pull_secret_mount=""
        local -a pull_secret_user_args=()
        if [ "$PULL_SECRET_AVAILABLE" = "true" ]; then
            # Map the invoking user into the container so it can read a 0600 host secret
            # without weakening the file's permissions for other host users.
            pull_secret_user_args=(--userns=keep-id --user "$(id -u):$(id -g)")
            pull_secret_mount="-v $(pwd)/pull-secret/pull-secret.json:/app/pull-secret.json:z -e OC_MIRROR_AUTHFILE=/app/pull-secret.json"
        fi

        local cache_dir_env="/app/data/cache"
        local cache_volume_mount=""
        if [ -n "$CACHE_DIR" ]; then
            mkdir -p "$CACHE_DIR" 2>/dev/null || sudo mkdir -p "$CACHE_DIR" 2>/dev/null || true
            chmod 777 "$CACHE_DIR" 2>/dev/null || sudo chmod 777 "$CACHE_DIR" 2>/dev/null || true
            cache_dir_env="$CACHE_DIR"
            cache_volume_mount="-v $CACHE_DIR:$CACHE_DIR:z"
        fi

        # Forward the host's outbound proxy settings. NODE_USE_ENV_PROXY makes Node's fetch
        # honor them; oc-mirror and oc read them directly.
        local -a proxy_args=()
        local proxy_var proxy_value
        local host_os
        host_os="$(uname -s)"
        for proxy_var in HTTP_PROXY HTTPS_PROXY NO_PROXY http_proxy https_proxy no_proxy; do
            if [ -n "${!proxy_var:-}" ]; then
                proxy_value="${!proxy_var}"
                # On macOS the container runs in the podman machine VM, where the host's loopback
                # is host.containers.internal. Rewrite proxy URLs the way podman machine rewrites
                # its own copy of these variables, so a local proxy (127.0.0.1:3128) stays reachable.
                if [ "$host_os" = "Darwin" ] && [ "$proxy_var" != "NO_PROXY" ] && [ "$proxy_var" != "no_proxy" ]; then
                    proxy_value="$(rewrite_loopback_proxy_url "$proxy_value")"
                fi
                proxy_args+=(-e "$proxy_var=$proxy_value")
            fi
        done
        if [ "${#proxy_args[@]}" -gt 0 ]; then
            proxy_args+=(-e NODE_USE_ENV_PROXY=1)
            print_status "Outbound proxy settings forwarded to the container"
        fi

        set +e
        run_output="$($CONTAINER_ENGINE run -d \
            --name "$CONTAINER_NAME" \
            -p "${WEB_BIND_HOST}:${WEB_PORT}:${CONTAINER_PORT}" \
            -v "$(pwd)/$DATA_DIR:/app/data:z" \
            "${pull_secret_user_args[@]}" \
            "${proxy_args[@]}" \
            $pull_secret_mount \
            $cache_volume_mount \
            -e PORT="$CONTAINER_PORT" \
            -e BIND_HOST="${BIND_HOST:-0.0.0.0}" \
            ${ALLOWED_HOSTS:+-e ALLOWED_HOSTS="${ALLOWED_HOSTS}"} \
            -e STORAGE_DIR=/app/data \
            -e HOST_DATA_DIR="$(pwd)/$DATA_DIR" \
            -e OC_MIRROR_CACHE_DIR="$cache_dir_env" \
            -e OC_MIRROR_BASE_MIRROR_DIR=/app/data/mirrors \
            --restart unless-stopped \
            "$image_tag" 2>&1)"
        local run_status=$?
        set -e

        if [ "$run_status" -eq 0 ]; then
            echo "$run_output"
            print_success "Container started successfully"
            return 0
        fi

        if container_exists; then
            $CONTAINER_ENGINE rm "$CONTAINER_NAME" >/dev/null 2>&1 || true
        fi

        if echo "$run_output" | grep -qiE 'address already in use|port is already allocated'; then
            if [ "$WEB_PORT_WAS_SET" = "true" ]; then
                print_error "Requested WEB_PORT $WEB_PORT is unavailable to Podman"
                print_error "Choose another port, for example: WEB_PORT=3002 ./mirror-gui.sh"
                exit 1
            fi

            if [ "$bind_attempt" -eq "$bind_retry_limit" ]; then
                print_error "Failed to find a usable host port after $bind_retry_limit attempts starting at $requested_port"
                exit 1
            fi

            print_warning "Podman could not bind host port $WEB_PORT. Trying the next available port..."
            WEB_PORT="$(find_available_port "$((WEB_PORT + 1))")" || {
                print_error "Unable to find a free host port for the web UI"
                exit 1
            }
            bind_attempt=$((bind_attempt + 1))
            continue
        fi

        echo "$run_output"
        print_error "Failed to start container"
        exit 1
    done
}

# Show status
show_status() {
    if ! is_container_running; then
        print_warning "Application is not running"
        print_status "Start it with: ./mirror-gui.sh"
        return 0
    fi

    local active_web_port
    active_web_port="$(get_running_web_port || true)"
    if [ -z "$active_web_port" ]; then
        active_web_port="$WEB_PORT"
    fi

    echo ""
    echo "=========================================="
    echo "  Mirror-GUI Application"
    echo "=========================================="
    echo ""
    print_success "Application is running!"
    echo ""
    echo "🌐 Web Interface: http://localhost:$active_web_port"
    echo "🔧 API Server: http://localhost:$active_web_port/api"
    echo ""
    echo "📁 Data Directory: $(pwd)/$DATA_DIR"
    echo "📦 Mirror Storage: $(pwd)/$DATA_DIR/mirrors/default"
    echo "📋 Container Name: $CONTAINER_NAME"
    echo "🔧 Container Engine: $CONTAINER_ENGINE"
    echo "🏗️  System Architecture: $ARCH_NAME"
    echo ""
    echo "📊 Container Status:"
    $CONTAINER_ENGINE ps --filter "name=$CONTAINER_NAME" --format "table {{.Names}}\t{{.Status}}\t{{.Ports}}"
    echo ""
    echo "📝 Useful Commands:"
    echo "  View logs:     ./mirror-gui.sh --logs"
    echo "  Stop app:      ./mirror-gui.sh --stop"
    echo "  Restart app:   ./mirror-gui.sh --restart"
    echo "  Status:        ./mirror-gui.sh --status"
    echo "  Help:          ./mirror-gui.sh --help"
    echo ""
}

# Show logs
show_logs() {
    if ! container_exists; then
        print_warning "Container '$CONTAINER_NAME' does not exist"
        return 0
    fi

    print_status "Container logs:"
    $CONTAINER_ENGINE logs -f $CONTAINER_NAME
}

# Parse command argument (only support --command format)
parse_command() {
    local cmd="${1:---start}"
    # Remove leading -- if present
    cmd="${cmd#--}"
    echo "$cmd"
}

# Main function
main() {
    local command
    command=$(parse_command "${1:-start}")
    
    case "$command" in
        start)
            echo "=========================================="
            echo "  Mirror-GUI Application"
            echo "=========================================="
            echo ""
            detect_architecture
            check_container_runtime
            check_pull_secret
            
            if is_container_running; then
                print_warning "Container is already running. Stopping it first..."
                stop_container
            elif container_exists; then
                print_warning "Removing stale container: $CONTAINER_NAME"
                $CONTAINER_ENGINE rm "$CONTAINER_NAME" >/dev/null 2>&1 || true
            fi

            ensure_available_web_port
            create_data_directories
            pull_image
            run_container
            
            # Wait a moment for container to start
            sleep 2
            
            show_status
            ;;
        stop)
            print_status "Stopping mirror-gui"
            check_container_runtime
            stop_container
            print_success "Application stopped"
            ;;
        restart)
            echo "=========================================="
            echo "  Mirror-GUI Application"
            echo "=========================================="
            echo ""
            detect_architecture
            check_container_runtime
            check_pull_secret
            stop_container
            sleep 2
            ensure_available_web_port
            create_data_directories
            pull_image
            run_container
            sleep 2
            show_status
            ;;
        status)
            check_container_runtime
            detect_architecture
            show_status
            ;;
        logs)
            check_container_runtime
            show_logs
            ;;
        help|--help|-h)
            echo "Usage: $0 [--stop|--restart|--status|--logs|--help]"
            echo ""
            echo "Running without arguments starts the application (default)."
            echo ""
            echo "Commands:"
            echo "  --stop    - Stop the application"
            echo "  --restart - Restart the application"
            echo "  --status  - Show container status"
            echo "  --logs    - Show container logs"
            echo "  --help, -h - Show this help message"
            echo ""
            echo "Environment:"
            echo "  WEB_PORT      - Override the host port used for the web UI (default: $DEFAULT_WEB_PORT)"
            echo "  WEB_BIND_HOST - Host address to publish (default: 127.0.0.1). 0.0.0.0 is unsupported."
            echo "  ALLOWED_HOSTS - Extra Host header names, comma-separated. Local names are always allowed."
            echo "  IMAGE_NAME    - Override the container image (default: registry.ci.openshift.org/ocp/5.0:mirror-gui)"
            echo "  CACHE_DIR  - Override the oc-mirror cache directory (absolute host path, e.g. /tmp/cache)"
            exit 0
            ;;
        *)
            echo "Error: Unknown command '$1'"
            echo ""
            echo "Usage: $0 [--stop|--restart|--status|--logs|--help]"
            echo ""
            echo "Use '$0 --help' for more information"
            exit 1
            ;;
    esac
}

# Run main function
main "$@"
