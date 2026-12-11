#--------------------------------------------------------------------------
# Base Image & Global Arguments
#--------------------------------------------------------------------------
# Use Microsoft's dev container base image for Ubuntu 24.04 (Noble)
FROM --platform=linux/amd64 mcr.microsoft.com/devcontainers/base:noble

# Avoid prompting for user input during installations
ARG DEBIAN_FRONTEND=noninteractive
# Set default user (matches base image) - used later for USER instruction
ARG USER=vscode
# Set default Python version for pyenv - can be overridden at build time
ARG PYTHON_VERSION=3.12

#--------------------------------------------------------------------------
# Install Basic System Tools & Dependencies using apt-get
#--------------------------------------------------------------------------
# Update apt list and install essential tools and dependencies needed for subsequent steps.
# Grouping these together helps with layer caching if these dependencies don't change often.
# Includes build tools for Python, Git, network tools, etc.
RUN apt-get update \
  && apt-get install -y --no-install-recommends \
  # Essentials for package management, downloading, version control
  ca-certificates \
  apt-transport-https \
  gnupg2 \
  curl \
  wget \
  unzip \
  git \
  # Build tools for Python and other software
  build-essential \
  make \
  libssl-dev \
  zlib1g-dev \
  libbz2-dev \
  libreadline-dev \
  libsqlite3-dev \
  llvm \
  libncurses5-dev \
  xz-utils \
  tk-dev \
  libxml2-dev \
  libxmlsec1-dev \
  libffi-dev \
  liblzma-dev \
  # Java runtime for PySpark/Databricks testing (JDK 17 = DBR 16.0+ default)
  openjdk-17-jdk-headless \
  # Clean up apt cache and lists to reduce image size
  && apt-get clean \
  && rm -rf /var/lib/apt/lists/*

#--------------------------------------------------------------------------
# System-level Installations (Run as root)
#--------------------------------------------------------------------------
# Switch to root user for installations requiring admin privileges
USER root

# Install Terraform
RUN \
  echo "Installing Terraform..." \
  && TERRAFORM_VERSION="1.14.9" \
  && wget -q "https://releases.hashicorp.com/terraform/${TERRAFORM_VERSION}/terraform_${TERRAFORM_VERSION}_linux_amd64.zip" \
  && unzip "terraform_${TERRAFORM_VERSION}_linux_amd64.zip" \
  && mv terraform /usr/local/bin/ \
  && rm "terraform_${TERRAFORM_VERSION}_linux_amd64.zip" \
  && chmod +x /usr/local/bin/terraform

#--------------------------------------------------------------------------
# User-specific Configuration & Installations (Run as ${USER})
#--------------------------------------------------------------------------
# Switch back to the non-root user defined by ARG USER (defaults to vscode)
USER ${USER}
# Define HOME path based on the user for convenience
ARG HOME="/home/${USER}"

# Configure environment variables for pyenv
# Set PYENV_ROOT and add pyenv directories (bin, shims) and user's local bin to PATH
# Prepending ensures pyenv versions take precedence
ENV PYENV_ROOT="${HOME}/.pyenv"
ENV PATH="${PYENV_ROOT}/shims:${PYENV_ROOT}/bin:${HOME}/.local/bin:${PATH}"

# Install pyenv for the specified user
RUN echo "Installing pyenv..." \
  && curl https://pyenv.run | bash

# Install Python using pyenv, set it as global, install uv, and rehash shims
# Running these together ensures the correct Python/pip is used for uv install
# Using --no-cache-dir with pip reduces layer size by not storing downloaded packages
RUN echo "Installing Python ${PYTHON_VERSION} via pyenv and setting up uv..." \
  && pyenv install ${PYTHON_VERSION} \
  && pyenv global ${PYTHON_VERSION} \
  # Ensure pip associated with the global python is used
  && python -m pip install --upgrade pip \
  && pip install --no-cache-dir uv \
  # Rehash shims to ensure uv command is available via pyenv shims
  && pyenv rehash \
  # Install pre-commit as an isolated uv tool (lands in ~/.local/bin, already on PATH)
  && uv tool install pre-commit \
  && echo "Python and uv setup complete."
#--------------------------------------------------------------------------
# Final Configuration (Optional)
#--------------------------------------------------------------------------
# Set the default working directory inside the container (optional)
# WORKDIR /workspace

# Verify installations (optional, uncomment to check during build)
# RUN echo "Verifying installations..." \
#    && command -v dotnet && dotnet --version \
#    && command -v node && node --version \
#    && command -v npm && npm --version \
#    && command -v func && func --version \
#    && command -v python && python --version \
#    && command -v pip && pip --version \
#    && command -v uv && uv --version \
#    && echo "Verification complete."

# Default command can be set here if needed, but often omitted for dev containers
# CMD [ "bash" ]
